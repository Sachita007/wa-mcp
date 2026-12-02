import { childLogger } from '../logger.ts'
import { getSetting, setSetting } from '../settings.ts'
import { UserError } from '../types.ts'
import { findCodexBinary, invalidateCodexStatus } from './codex.ts'

/**
 * Sign in to Codex with a ChatGPT subscription from wa-mcp (setup page / MCP tools), and list Codex's models.
 * Everything goes through the user's own `codex` CLI, so credentials end up exactly where `codex login` puts them
 * (~/.codex/auth.json); wa-mcp never sees or stores tokens.
 *
 * Methods:
 *  - device:  `codex login --device-auth` → a link + one-time code. Works from any browser/device (remote servers too).
 *  - browser: `codex login` → an OAuth link whose callback is http://localhost:1455 on THIS machine, so the browser
 *             must run on the same machine as wa-mcp.
 */
const log = childLogger('codex-auth')

export type CodexLoginMethod = 'device' | 'browser'

export interface CodexLoginState {
	state: 'idle' | 'pending' | 'success' | 'failed' | 'cancelled'
	method: CodexLoginMethod | null
	/** where the user must go */
	url: string | null
	/** one-time code to type there (device method) */
	code: string | null
	message: string | null
	started_at: number | null
	finished_at: number | null
}

const IDLE: CodexLoginState = { state: 'idle', method: null, url: null, code: null, message: null, started_at: null, finished_at: null }
let login: CodexLoginState = { ...IDLE }
let proc: ReturnType<typeof Bun.spawn> | null = null
let killTimer: ReturnType<typeof setTimeout> | null = null
const LOGIN_TIMEOUT_MS = 15 * 60_000

// eslint-disable-next-line no-control-regex
export const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')

/** Pull the sign-in link and (device flow) one-time code out of `codex login` output. */
export function parseLoginOutput(text: string, method: CodexLoginMethod): { url: string | null; code: string | null } {
	const clean = stripAnsi(text)
	const urls = clean.match(/https:\/\/[^\s"'<>]+/g) ?? []
	const url = method === 'device' ? (urls.find(u => /\/device\b/.test(u)) ?? urls[0] ?? null) : (urls.find(u => /\/oauth\/authorize/.test(u)) ?? null)
	const code = method === 'device' ? (clean.match(/\b[A-Z0-9]{4}-[A-Z0-9]{4,6}\b/)?.[0] ?? null) : null
	return { url, code }
}

export function codexLoginState(): CodexLoginState {
	return { ...login }
}

function finish(state: CodexLoginState['state'], message: string | null) {
	if (killTimer) clearTimeout(killTimer)
	killTimer = null
	proc = null
	login = { ...login, state, message, finished_at: Date.now(), ...(state === 'success' ? { url: null, code: null } : {}) }
	invalidateCodexStatus()
}

/**
 * Start a sign-in. Resolves once the link (and code) are known, so the caller can show them;
 * the login itself completes in the background (poll codexLoginState()).
 */
export async function startCodexLogin(method: CodexLoginMethod = 'device'): Promise<CodexLoginState> {
	const bin = findCodexBinary()
	if (!bin) throw new UserError('Codex CLI is not installed. Install it first: npm i -g @openai/codex')
	if (proc && login.state === 'pending') {
		if (login.method === method && login.url) return codexLoginState()
		cancelCodexLogin()
	}
	const args = method === 'device' ? [bin, 'login', '--device-auth'] : [bin, 'login']
	let p: ReturnType<typeof Bun.spawn>
	try {
		// BROWSER=true: don't let codex try to open a browser on a (possibly headless) server; we show the link instead.
		p = Bun.spawn(args, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, BROWSER: 'true', NO_COLOR: '1' } })
	} catch (err) {
		throw new UserError(`Could not start codex login: ${(err as Error).message}`)
	}
	proc = p
	login = { ...IDLE, state: 'pending', method, started_at: Date.now() }
	let buf = ''
	let resolveReady!: () => void
	const ready = new Promise<void>(r => (resolveReady = r))
	const pump = async (stream: ReadableStream<Uint8Array>) => {
		const dec = new TextDecoder()
		for await (const chunk of stream) {
			buf += dec.decode(chunk, { stream: true })
			if (proc !== p) continue
			const got = parseLoginOutput(buf, method)
			if (got.url && (method === 'browser' || got.code)) {
				login = { ...login, url: got.url, code: got.code }
				resolveReady()
			}
		}
	}
	void pump(p.stdout as ReadableStream<Uint8Array>)
	void pump(p.stderr as ReadableStream<Uint8Array>)
	killTimer = setTimeout(() => {
		if (proc === p) {
			p.kill()
			finish('failed', 'Sign-in timed out (15 minutes). Start again.')
		}
	}, LOGIN_TIMEOUT_MS)
	void p.exited.then(code => {
		resolveReady()
		if (proc !== p) return // cancelled or superseded
		const tail = stripAnsi(buf).trim().split('\n').filter(l => l.trim() && !/^WARNING/.test(l)).slice(-2).join(' ').slice(0, 300)
		if (code === 0) {
			log.info('codex login succeeded')
			finish('success', 'Signed in to Codex.')
		} else {
			log.warn({ code, tail }, 'codex login failed')
			finish('failed', tail || `codex login exited with code ${code}`)
		}
	})
	await Promise.race([ready, Bun.sleep(20_000)])
	if (login.state === 'pending' && !login.url) {
		cancelCodexLogin()
		throw new UserError(`codex login did not print a sign-in link. Output: ${stripAnsi(buf).trim().slice(-300)}`)
	}
	return codexLoginState()
}

export function cancelCodexLogin(): CodexLoginState {
	if (proc) {
		const p = proc
		proc = null
		try {
			p.kill()
		} catch {}
		if (killTimer) clearTimeout(killTimer)
		killTimer = null
		login = { ...login, state: 'cancelled', message: 'Sign-in cancelled.', finished_at: Date.now() }
	}
	return codexLoginState()
}

async function run(args: string[], timeoutMs = 20_000): Promise<{ code: number; out: string }> {
	const p = Bun.spawn(args, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, NO_COLOR: '1' } })
	const t = setTimeout(() => p.kill(), timeoutMs)
	try {
		const [o, e] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
		return { code: await p.exited, out: o + (e ? '\n' + e : '') }
	} finally {
		clearTimeout(t)
	}
}

export async function codexLogout(): Promise<string> {
	const bin = findCodexBinary()
	if (!bin) throw new UserError('Codex CLI is not installed.')
	cancelCodexLogin()
	const r = await run([bin, 'logout'])
	invalidateCodexStatus()
	login = { ...IDLE }
	if (r.code !== 0) throw new UserError(`codex logout failed: ${stripAnsi(r.out).trim().slice(-300)}`)
	return 'Signed out of Codex.'
}

// ---------- models ----------
export interface CodexModel {
	slug: string
	name: string
	description: string | null
	default_reasoning: string | null
	reasoning_levels: string[]
}

let modelCache: { at: number; models: CodexModel[] } | null = null

/** Parse `codex debug models` JSON into the user-visible model list. */
export function parseModelCatalog(json: unknown): CodexModel[] {
	const list = (json as { models?: unknown[] })?.models
	if (!Array.isArray(list)) return []
	const out: CodexModel[] = []
	for (const m of list as Record<string, unknown>[]) {
		if (!m || typeof m.slug !== 'string') continue
		if (m.visibility && m.visibility !== 'list') continue
		const levels = Array.isArray(m.supported_reasoning_levels)
			? (m.supported_reasoning_levels as unknown[]).map(l => (typeof l === 'string' ? l : (l as { effort?: string })?.effort)).filter((l): l is string => typeof l === 'string')
			: []
		out.push({
			slug: m.slug,
			name: typeof m.display_name === 'string' ? m.display_name : m.slug,
			description: typeof m.description === 'string' ? m.description : null,
			default_reasoning: typeof m.default_reasoning_level === 'string' ? m.default_reasoning_level : null,
			reasoning_levels: levels
		})
	}
	return out
}

/** Models offered by the installed Codex CLI for the signed-in account (cached 10 min). */
export async function listCodexModels(force = false): Promise<CodexModel[]> {
	if (!force && modelCache && Date.now() - modelCache.at < 10 * 60_000) return modelCache.models
	const bin = findCodexBinary()
	if (!bin) throw new UserError('Codex CLI is not installed.')
	const r = await run([bin, 'debug', 'models'])
	if (r.code !== 0) throw new UserError(`Could not list Codex models: ${stripAnsi(r.out).trim().slice(-300)}`)
	let parsed: unknown
	try {
		parsed = JSON.parse(r.out.slice(r.out.indexOf('{'), r.out.lastIndexOf('}') + 1))
	} catch {
		throw new UserError('Could not read the Codex model list (unexpected output). Update Codex: codex update')
	}
	const models = parseModelCatalog(parsed)
	modelCache = { at: Date.now(), models }
	return models
}

// ---------- AI config (provider / model / reasoning effort) ----------
export interface AiConfig {
	provider: 'codex' | 'client'
	model: string | null
	reasoning_effort: string | null
}

export function aiConfig(): AiConfig {
	return { provider: getSetting('ai_provider'), model: getSetting('ai_model'), reasoning_effort: getSetting('ai_reasoning_effort') }
}

/** Validate against Codex's model list (when it can be read) and save. undefined = leave unchanged, null = default. */
export async function updateAiConfig(patch: { model?: string | null; reasoning_effort?: string | null; provider?: 'codex' | 'client' }): Promise<AiConfig> {
	const { model, reasoning_effort, provider } = patch
	if (model === undefined && reasoning_effort === undefined && provider === undefined) throw new UserError('Pass model, reasoning_effort and/or provider.')
	if (provider !== undefined && provider !== 'codex' && provider !== 'client') throw new UserError('provider must be "codex" or "client".')
	if (reasoning_effort && !/^[a-z]+$/.test(reasoning_effort)) throw new UserError('reasoning_effort must be a word like "low", "medium" or "high".')
	let models: CodexModel[] | null = null
	try {
		models = await listCodexModels()
	} catch {}
	const nextModel = model === undefined ? getSetting('ai_model') : model
	const info = models && nextModel ? models.find(m => m.slug === nextModel) : null
	if (models && nextModel && !info) throw new UserError(`Unknown model "${nextModel}". Available: ${models.map(m => m.slug).join(', ')}`)
	const nextEffort = reasoning_effort === undefined ? getSetting('ai_reasoning_effort') : reasoning_effort
	if (nextEffort && info && info.reasoning_levels.length && !info.reasoning_levels.includes(nextEffort)) {
		if (reasoning_effort === undefined) setSetting('ai_reasoning_effort', null) // model changed; old effort no longer valid
		else throw new UserError(`${info.slug} supports reasoning: ${info.reasoning_levels.join(', ')}`)
	}
	if (model !== undefined) setSetting('ai_model', model)
	if (reasoning_effort !== undefined) setSetting('ai_reasoning_effort', reasoning_effort)
	if (provider !== undefined) setSetting('ai_provider', provider)
	return aiConfig()
}
