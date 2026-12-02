import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs } from '../config.ts'
import { childLogger } from '../logger.ts'
import { getSetting } from '../settings.ts'
import { UserError } from '../types.ts'
import type { JsonSchema } from './schemas.ts'

const log = childLogger('ai')

export interface CodexStatus {
	available: boolean
	path: string | null
	version: string | null
	logged_in: boolean | null
	detail: string | null
}

export type CodexRunner = (prompt: string, schema: JsonSchema) => Promise<unknown>

let runnerOverride: CodexRunner | null = null
let statusOverride: CodexStatus | null = null
/** Tests only: replace the codex runner (null restores the real one). */
export function __setCodexRunnerForTests(fn: CodexRunner | null) {
	runnerOverride = fn
}
/** Tests only: force the codex status (null restores real detection). */
export function __setCodexStatusForTests(s: CodexStatus | null) {
	statusOverride = s
	cache = null
}

function candidatePaths(): string[] {
	const exe = process.platform === 'win32' ? 'codex.cmd' : 'codex'
	const list = [join(homedir(), '.local', 'bin', 'codex'), '/usr/local/bin/codex', '/opt/homebrew/bin/codex']
	if (process.platform === 'win32' && process.env.APPDATA) list.push(join(process.env.APPDATA, 'npm', exe), join(process.env.APPDATA, 'npm', 'codex.exe'))
	return list
}

export function findCodexBinary(): string | null {
	const configured = getSetting('codex_path')
	if (configured) return existsSync(configured) ? configured : (Bun.which(configured) ?? null)
	const onPath = Bun.which('codex')
	if (onPath) return onPath
	return candidatePaths().find(p => existsSync(p)) ?? null
}

async function capture(cmd: string[], timeoutMs = 10_000): Promise<{ code: number; out: string }> {
	const proc = Bun.spawn(cmd, { stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' })
	const timer = setTimeout(() => proc.kill(), timeoutMs)
	try {
		const [o, e] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
		const code = await proc.exited
		return { code, out: (o + '\n' + e).trim() }
	} finally {
		clearTimeout(timer)
	}
}

let cache: { at: number; value: CodexStatus } | null = null

/** Forget the cached status (after login/logout). */
export function invalidateCodexStatus() {
	cache = null
}

export async function codexStatus(): Promise<CodexStatus> {
	if (statusOverride) return statusOverride
	if (cache && Date.now() - cache.at < 60_000) return cache.value
	const value = await detect()
	cache = { at: Date.now(), value }
	return value
}

async function detect(): Promise<CodexStatus> {
	const path = findCodexBinary()
	if (!path) return { available: false, path: null, version: null, logged_in: null, detail: 'Codex CLI not found. Install it (npm i -g @openai/codex) and run `codex login`, or set the codex_path setting.' }
	let version: string | null = null
	try {
		const r = await capture([path, '--version'])
		if (r.code !== 0) return { available: false, path, version: null, logged_in: null, detail: `codex --version failed: ${r.out.slice(0, 200)}` }
		version = r.out.split('\n')[0]?.trim() || null
	} catch (err) {
		return { available: false, path, version: null, logged_in: null, detail: `Could not run codex: ${(err as Error).message}` }
	}
	let logged_in: boolean | null = null
	let detail: string | null = null
	try {
		const r = await capture([path, 'login', 'status'])
		if (r.code === 0 && !/not logged in/i.test(r.out)) logged_in = true
		else if (r.code !== 0 || /not logged in/i.test(r.out)) logged_in = false
		detail = r.out.split('\n')[0]?.slice(0, 200) || null
		if (logged_in === false) detail = 'Not logged in. Run `codex login` first.'
	} catch {
		logged_in = null
	}
	return { available: logged_in !== false, path, version, logged_in, detail }
}

/** Extract the first balanced JSON object from free text. */
export function extractJson(text: string): unknown {
	try {
		return JSON.parse(text)
	} catch {}
	const start = text.indexOf('{')
	if (start < 0) throw new Error('no JSON object in output')
	let depth = 0
	let inStr = false
	let esc = false
	for (let i = start; i < text.length; i++) {
		const c = text[i]!
		if (inStr) {
			if (esc) esc = false
			else if (c === '\\') esc = true
			else if (c === '"') inStr = false
			continue
		}
		if (c === '"') inStr = true
		else if (c === '{') depth++
		else if (c === '}' && --depth === 0) return JSON.parse(text.slice(start, i + 1))
	}
	throw new Error('unterminated JSON object in output')
}

/** Run `codex exec` non-interactively with a JSON schema for the final answer. */
export async function runCodex(prompt: string, schema: JsonSchema, opts?: { timeoutMs?: number }): Promise<unknown> {
	if (runnerOverride) return runnerOverride(prompt, schema)
	const bin = findCodexBinary()
	if (!bin) throw new UserError('Codex CLI is not installed (or codex_path is wrong). Install it and run `codex login`, or use provider "client".')
	const timeoutMs = opts?.timeoutMs ?? 5 * 60_000
	const tmp = ensureDirs().tmp
	const base = await mkdtemp(join(tmp, 'codex-'))
	const work = join(base, 'work')
	await mkdir(work)
	const schemaFile = join(base, 'schema.json')
	const outFile = join(base, 'out.json')
	try {
		await writeFile(schemaFile, JSON.stringify(schema))
		const model = getSetting('ai_model')
		const effort = getSetting('ai_reasoning_effort')
		const args = [
			bin, 'exec', '--skip-git-repo-check', '--ephemeral', '-s', 'read-only', '--color', 'never', '-C', work, '--output-schema', schemaFile, '-o', outFile,
			...(model ? ['-m', model] : []),
			...(effort ? ['-c', `model_reasoning_effort=${JSON.stringify(effort)}`] : []),
			'-'
		]
		let proc: ReturnType<typeof Bun.spawn>
		try {
			proc = Bun.spawn(args, { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', cwd: work })
		} catch (err) {
			throw new UserError(`Could not start Codex CLI (${bin}): ${(err as Error).message}`)
		}
		let timedOut = false
		const timer = setTimeout(() => {
			timedOut = true
			proc.kill()
		}, timeoutMs)
		try {
			const stdin = proc.stdin as import('bun').FileSink
			stdin.write(prompt)
			await stdin.end()
			const [stdout, stderr] = await Promise.all([new Response(proc.stdout as ReadableStream).text(), new Response(proc.stderr as ReadableStream).text()])
			const code = await proc.exited
			if (timedOut) throw new UserError(`Codex analysis timed out after ${Math.round(timeoutMs / 1000)}s.`)
			if (code !== 0) {
				log.warn({ code, stderr: stderr.slice(-1000) }, 'codex exec failed')
				if (/not logged in|log ?in|auth|401|unauthori[sz]ed|credentials/i.test(stderr)) throw new UserError('Codex is not logged in. Run `codex login` first.')
				throw new UserError(`Codex exited with code ${code}: ${stderr.trim().split('\n').slice(-3).join(' ').slice(0, 400)}`)
			}
			let text = ''
			try {
				text = await readFile(outFile, 'utf8')
			} catch {
				text = stdout
			}
			try {
				return extractJson(text)
			} catch {
				try {
					return extractJson(stdout)
				} catch {
					throw new UserError('Codex returned a response that was not valid JSON.')
				}
			}
		} finally {
			clearTimeout(timer)
		}
	} finally {
		await rm(base, { recursive: true, force: true }).catch(() => {})
	}
}
