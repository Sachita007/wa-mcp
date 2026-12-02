import { randomBytes } from 'node:crypto'
import QRCode from 'qrcode'
import { appState, isLinked } from '../app.ts'
import { appVersion, dataDirIsCustom, selfCommand } from '../cli/runtime.ts'
import { paths } from '../config.ts'
import { aiConfig, cancelCodexLogin, codexLoginState, codexLogout, codexStatus, invalidateCodexStatus, listCodexModels, startCodexLogin, updateAiConfig } from '../ai/index.ts'
import { childLogger } from '../logger.ts'
import { handleMcpRequest } from '../mcp/server.ts'
import { getInternal, setInternal } from '../settings.ts'
import { UserError } from '../types.ts'
import { listDeliveries, listWebhooks, testWebhook } from '../webhooks/index.ts'
import { wa } from '../wa/client.ts'
import { SETUP_PAGE } from './page.ts'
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

export function snippetsFor(host: string, port: number) {
	const need = tokenRequired(host)
	return buildSnippets({ url: `http://${urlHost(host)}:${port}/mcp`, self: selfCommand(), token: need ? getAccessToken() : null, dataDir: dataDirIsCustom() ? paths().dataDir : null })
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
		mcp_url: `http://${urlHost(host)}:${port}/mcp`,
		token_required: tokenRequired(host),
		webhooks,
		app_state: appState()
	}
}

async function route(req: Request, host: string, port: number): Promise<Response> {
	const url = new URL(req.url)
	const path = url.pathname
	const need = tokenRequired(host)
	const gate = gateRequest({
		method: req.method,
		path,
		host: req.headers.get('host'),
		origin: req.headers.get('origin'),
		auth: req.headers.get('authorization'),
		boundHost: host,
		token: need ? getAccessToken() : null,
		requireToken: need
	})
	if (!gate.ok) return json({ error: gate.message }, gate.status)

	if (path === '/mcp' || path.startsWith('/mcp/')) return handleMcpRequest(req)
	if (path === '/health') return json({ ok: true, app: 'wa-mcp', version: appVersion(), data_dir: paths().dataDir, state: wa.status().state })
	if (path === '/' || path === '/index.html') return new Response(SETUP_PAGE, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY' } })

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
		return json({ url: `http://${urlHost(host)}:${port}/mcp`, token_required: need, snippets: snippetsFor(host, port) })
	}
	return json({ error: 'Not found' }, 404)
}

export function startHttpServer(opts: { host: string; port: number }): ServerHandle {
	const { host } = opts
	let boundPort = opts.port
	const server = Bun.serve({
		hostname: host,
		port: opts.port,
		idleTimeout: 0,
		async fetch(req) {
			try {
				return await route(req, host, boundPort)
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
