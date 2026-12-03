import { randomBytes } from 'node:crypto'
import QRCode from 'qrcode'
import { appState, isLinked } from '../app.ts'
import { appVersion, dataDirIsCustom, selfCommand } from '../cli/runtime.ts'
import { paths, publicUrl, trustProxy } from '../config.ts'
import { aiConfig, cancelCodexLogin, codexLoginState, codexLogout, codexStatus, invalidateCodexStatus, listCodexModels, startCodexLogin, updateAiConfig } from '../ai/index.ts'
import { childLogger } from '../logger.ts'
import { handleMcpRequest } from '../mcp/server.ts'
import { getInternal, setInternal } from '../settings.ts'
import { UserError } from '../types.ts'
import { listDeliveries, listWebhooks, testWebhook } from '../webhooks/index.ts'
import { wa } from '../wa/client.ts'
import { clearSessionCookie, issueSession, loadPasswordHash, rotateSessionSecret, LoginLimiter, loginEnabled, readCookie, SESSION_COOKIE, sessionCookie, verifyPassword, verifySession } from './auth.ts'
import { LOGIN_PAGE, SETUP_PAGE } from './page.ts'
import { gateRequest, isLoopbackHost, tokenRequired } from './security.ts'
import { buildSnippets } from './snippets.ts'

const log = childLogger('web')

let tokenOverride: string | null = process.env.WA_MCP_TOKEN || null
export function setTokenOverride(t: string | null) {
	tokenOverride = t
}

/** The access token: explicit override, else the one stored in the DB (generated on first use). */
export function getAccessToken(): string {
	if (tokenOverride) return tokenOverride
	const t = getInternal<string | null>('http_token', null)
	if (t) return t
	const fresh = randomBytes(32).toString('hex')
	setInternal('http_token', fresh)
	return fresh
}

/** Replace the stored access token (MCP clients must be updated). Not possible when the token comes from --token/WA_MCP_TOKEN. */
export function rotateAccessToken(): string {
	if (tokenOverride) throw new UserError('The access token is set by WA_MCP_TOKEN or --token; change it there.')
	const fresh = randomBytes(32).toString('hex')
	setInternal('http_token', fresh)
	return fresh
}

const limiter = new LoginLimiter()
/** argon2 verifies running right now; more are refused so a burst can't pin the CPU. */
let verifying = 0
const MAX_VERIFYING = 4

export interface ServerHandle {
	url: string
	host: string
	port: number
	stop(): Promise<void>
}

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: JSON_HEADERS })

export function urlHost(host: string): string {
	if (host === '0.0.0.0' || host === '::') return '127.0.0.1'
	return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
}

/** The MCP URL clients should use: the public URL behind a proxy, else the local address. */
export function mcpUrl(host: string, port: number): string {
	const pub = publicUrl()
	return pub ? `${pub}/mcp` : `http://${urlHost(host)}:${port}/mcp`
}

export function snippetsFor(host: string, port: number) {
	const need = tokenRequired(host) || !!publicUrl()
	return buildSnippets({ url: mcpUrl(host, port), self: selfCommand(), token: need ? getAccessToken() : null, dataDir: dataDirIsCustom() ? paths().dataDir : null })
}

async function statusBody(host: string, port: number) {
	const c = wa.status()
	const { qr, ...conn } = c
	const codex = await codexStatus().catch(() => null)
	let webhooks = 0
	try {
		webhooks = listWebhooks().length
	} catch {}
	return {
		ok: true,
		app: 'wa-mcp',
		version: appVersion(),
		data_dir: paths().dataDir,
		linked: isLinked(),
		connection: { ...conn, qr_id: qr ? Bun.hash(qr).toString(36) : null, has_qr: !!qr },
		codex,
		mcp_url: mcpUrl(host, port),
		token_required: tokenRequired(host),
		remote: !!publicUrl(),
		login_enabled: loginEnabled(),
		webhooks,
		app_state: appState()
	}
}

const HTML_HEADERS: Record<string, string> = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' }
const htmlHeaders = () => (publicUrl()?.startsWith('https:') ? { ...HTML_HEADERS, 'strict-transport-security': 'max-age=31536000' } : HTML_HEADERS)

/** Client address for rate limiting: the proxy's X-Real-IP when trusted, else the socket peer. */
export function clientIp(req: Request, peer: string | null, trust = trustProxy()): string {
	if (trust) {
		// Only X-Real-IP: the proxy overwrites it. X-Forwarded-For's first entry is client-controlled.
		const real = req.headers.get('x-real-ip')?.trim()
		if (real) return real
	}
	return peer ?? 'unknown'
}

function secureCookies(req: Request): boolean {
	if (publicUrl()?.startsWith('https:')) return true
	return trustProxy() && req.headers.get('x-forwarded-proto') === 'https'
}

async function handleLogin(req: Request, ip: string): Promise<Response> {
	if (!loginEnabled()) return json({ error: 'Login is not enabled on this server' }, 404)
	const wait = limiter.retryAfter(ip)
	if (wait) return new Response(JSON.stringify({ error: `Too many attempts. Try again in ${Math.ceil(wait / 60)} min.` }), { status: 429, headers: { ...JSON_HEADERS, 'retry-after': String(wait) } })
	if (verifying >= MAX_VERIFYING) return new Response(JSON.stringify({ error: 'Busy, try again in a moment.' }), { status: 429, headers: { ...JSON_HEADERS, 'retry-after': '2' } })
	const body = (await req.json().catch(() => ({}))) as { password?: unknown }
	const password = typeof body.password === 'string' ? body.password : ''
	// Count the attempt before verifying so concurrent requests can't all slip past the limit.
	limiter.fail(ip)
	verifying++
	let ok: boolean
	try {
		ok = await verifyPassword(password)
	} finally {
		verifying--
	}
	if (!ok) {
		log.warn({ ip }, 'failed setup-page login')
		return json({ error: 'Wrong password' }, 401)
	}
	limiter.success(ip)
	const s = issueSession()
	return new Response(JSON.stringify({ ok: true }), { headers: { ...JSON_HEADERS, 'set-cookie': sessionCookie(s.value, s.expires, secureCookies(req)) } })
}

async function route(req: Request, host: string, port: number, peer: string | null): Promise<Response> {
	const url = new URL(req.url)
	const path = url.pathname
	const need = tokenRequired(host)
	const login = loginEnabled()
	const session = login && verifySession(readCookie(req.headers.get('cookie'), SESSION_COOKIE))
	const gate = gateRequest({
		method: req.method,
		path,
		host: req.headers.get('host'),
		origin: req.headers.get('origin'),
		auth: req.headers.get('authorization'),
		boundHost: host,
		token: need || login ? getAccessToken() : null,
		requireToken: need,
		session,
		loginEnabled: login
	})
	if (!gate.ok) return json({ error: gate.message }, gate.status)

	if (path === '/login' && req.method === 'POST') return handleLogin(req, clientIp(req, peer))
	if (path === '/logout' && req.method === 'POST') {
		// Single-user server: signing out ends every session, so a leaked cookie can be revoked.
		if (session) rotateSessionSecret()
		return new Response(JSON.stringify({ ok: true }), { headers: { ...JSON_HEADERS, 'set-cookie': clearSessionCookie(secureCookies(req)) } })
	}

	if (path === '/mcp' || path.startsWith('/mcp/')) return handleMcpRequest(req)
	if (path === '/health') return json({ ok: true, app: 'wa-mcp', version: appVersion(), ...(publicUrl() ? {} : { data_dir: paths().dataDir }), state: wa.status().state })
	if (path === '/' || path === '/index.html') return new Response(login && !session ? LOGIN_PAGE : SETUP_PAGE.replace('__LOGIN_ENABLED__', String(login)), { headers: htmlHeaders() })

	if (path === '/api/status' && req.method === 'GET') return json(await statusBody(host, port))
	if (path === '/api/qr.svg' && req.method === 'GET') {
		const qr = wa.status().qr
		if (!qr) return new Response('no qr', { status: 404, headers: { 'cache-control': 'no-store' } })
		const svg = await QRCode.toString(qr, { type: 'svg', margin: 1 })
		return new Response(svg, { headers: { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' } })
	}
	if (path === '/api/pair' && req.method === 'POST') {
		const body = (await req.json().catch(() => ({}))) as { phone?: string }
		const code = await wa.requestPairingCode(String(body.phone ?? ''))
		return json({ code })
	}
	if (path === '/api/logout' && req.method === 'POST') {
		await wa.logout()
		// start a fresh socket so a new QR shows up
		await wa.start().catch(() => {})
		return json({ ok: true })
	}
	if (path === '/api/webhooks' && req.method === 'GET') return json({ webhooks: listWebhooks() })
	if (path === '/api/deliveries' && req.method === 'GET') {
		const rows = listDeliveries({ limit: 20 }).map(({ payload: _p, ...r }) => r)
		return json({ deliveries: rows })
	}
	const t = /^\/api\/webhooks\/(\d+)\/test$/.exec(path)
	if (t && req.method === 'POST') {
		const r = await testWebhook(Number(t[1]))
		return json(r)
	}
	// ---- Codex sign-in & AI model ----
	if (path === '/api/ai' && req.method === 'GET') {
		if (url.searchParams.has('refresh')) invalidateCodexStatus()
		const codex = await codexStatus().catch(() => null)
		let models: unknown = []
		let models_error: string | null = null
		if (codex?.path) {
			try {
				models = await listCodexModels(url.searchParams.has('refresh'))
			} catch (e) {
				models_error = (e as Error).message
			}
		}
		return json({ codex, sign_in: codexLoginState(), config: aiConfig(), models, models_error })
	}
	if (path === '/api/ai/login' && req.method === 'POST') {
		const body = (await req.json().catch(() => ({}))) as { method?: string; cancel?: boolean }
		if (body.cancel) return json(cancelCodexLogin())
		return json(await startCodexLogin(body.method === 'browser' ? 'browser' : 'device'))
	}
	if (path === '/api/ai/logout' && req.method === 'POST') return json({ message: await codexLogout() })
	if (path === '/api/ai/config' && req.method === 'POST') {
		const body = (await req.json().catch(() => ({}))) as { model?: string | null; reasoning_effort?: string | null; provider?: 'codex' | 'client' }
		return json(await updateAiConfig({ model: body.model, reasoning_effort: body.reasoning_effort, provider: body.provider }))
	}
	if (path === '/api/config-snippets' && req.method === 'GET') {
		return json({ url: mcpUrl(host, port), token_required: need || !!publicUrl(), remote: !!publicUrl(), snippets: snippetsFor(host, port) })
	}
	// ---- MCP link + access token (shown to the signed-in page) ----
	if (path === '/api/access' && req.method === 'GET') {
		return json({ mcp_url: mcpUrl(host, port), token: getAccessToken(), token_fixed: !!tokenOverride, login_enabled: login })
	}
	if (path === '/api/access/rotate' && req.method === 'POST') {
		const token = rotateAccessToken()
		log.warn('access token rotated from the setup page')
		return json({ mcp_url: mcpUrl(host, port), token, token_fixed: false, login_enabled: login })
	}
	return json({ error: 'Not found' }, 404)
}

export function startHttpServer(opts: { host: string; port: number }): ServerHandle {
	const { host } = opts
	// Fail fast on bad server config instead of 500s on every request.
	publicUrl()
	const login = loadPasswordHash()
	if (login) log.info('setup-page login enabled')
	else if (!isLoopbackHost(host)) log.warn('no WA_MCP_PASSWORD_HASH set: the setup page asks for the access token instead of a password')
	let boundPort = opts.port
	const server = Bun.serve({
		hostname: host,
		port: opts.port,
		idleTimeout: 0,
		async fetch(req, srv) {
			try {
				return await route(req, host, boundPort, srv.requestIP(req)?.address ?? null)
			} catch (err) {
				if (err instanceof UserError) return json({ error: err.message }, 400)
				log.error({ err, url: req.url }, 'request failed')
				return json({ error: err instanceof Error ? err.message : 'Internal error' }, 500)
			}
		}
	})
	const port = server.port ?? opts.port
	boundPort = port
	const url = `http://${urlHost(host)}:${port}`
	if (!isLoopbackHost(host)) log.warn({ host }, 'listening on a non-loopback address; access token is required')
	return { url, host, port, stop: async () => void (await server.stop(true)) }
}
