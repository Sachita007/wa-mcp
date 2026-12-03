import { timingSafeEqual } from 'node:crypto'

const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

export function isLoopbackHost(host: string): boolean {
	const h = host.toLowerCase().replace(/^\[|\]$/g, '')
	return h === 'localhost' || h === '::1' || h === '::ffff:127.0.0.1' || /^127\.\d+\.\d+\.\d+$/.test(h)
}

/** Strip the port from a Host header value. */
export function hostnameOf(hostHeader: string): string {
	const h = hostHeader.trim().toLowerCase()
	if (h.startsWith('[')) {
		const end = h.indexOf(']')
		return end > 0 ? h.slice(0, end + 1) : h
	}
	const i = h.lastIndexOf(':')
	return i >= 0 && h.indexOf(':') === i ? h.slice(0, i) : h
}

/**
 * DNS-rebinding protection. When bound to loopback only loopback names are accepted.
 * When bound to a non-loopback address the access token protects the server (the Host can legitimately be anything).
 */
export function hostAllowed(hostHeader: string | null | undefined, boundHost: string): boolean {
	if (!hostHeader) return false
	if (!isLoopbackHost(boundHost)) return true
	const name = hostnameOf(hostHeader)
	return LOOPBACK_NAMES.has(name) || name === boundHost.toLowerCase()
}

/** For state-changing requests: a browser-supplied Origin must be same-origin with the Host. No Origin (CLI/MCP clients) is fine. */
export function originAllowed(origin: string | null | undefined, hostHeader: string | null | undefined): boolean {
	if (!origin) return true
	if (origin === 'null') return false
	try {
		return new URL(origin).host.toLowerCase() === (hostHeader ?? '').trim().toLowerCase()
	} catch {
		return false
	}
}

export function tokenRequired(bindHost: string, env: Record<string, string | undefined> = process.env): boolean {
	return env.WA_MCP_REQUIRE_TOKEN === '1' || !isLoopbackHost(bindHost)
}

export function checkBearer(authHeader: string | null | undefined, token: string): boolean {
	if (!authHeader) return false
	const m = /^Bearer\s+(.+)$/i.exec(authHeader.trim())
	if (!m) return false
	const a = Buffer.from(m[1]!.trim())
	const b = Buffer.from(token)
	return a.length === b.length && timingSafeEqual(a, b)
}

export type Gate = { ok: true } | { ok: false; status: number; message: string }

/**
 * Full request gate: Host check, Origin check on unsafe methods, then auth.
 * /mcp needs the bearer token. /api/* accepts the bearer token or a logged-in page session; when page login is
 * enabled /api/* always needs one of them, even on loopback.
 */
export function gateRequest(input: { method: string; path: string; host: string | null; origin: string | null; auth: string | null; boundHost: string; token: string | null; requireToken: boolean; session?: boolean; loginEnabled?: boolean }): Gate {
	if (!hostAllowed(input.host, input.boundHost)) return { ok: false, status: 403, message: 'Forbidden: unexpected Host header' }
	const unsafe = !['GET', 'HEAD', 'OPTIONS'].includes(input.method.toUpperCase())
	if (unsafe && !originAllowed(input.origin, input.host)) return { ok: false, status: 403, message: 'Forbidden: cross-origin request' }
	const bearer = !!input.token && checkBearer(input.auth, input.token)
	const isMcp = input.path === '/mcp' || input.path.startsWith('/mcp/')
	if (isMcp && input.requireToken && !bearer) return { ok: false, status: 401, message: 'Unauthorized: missing or invalid access token' }
	const isApi = input.path.startsWith('/api/')
	if (isApi && (input.requireToken || input.loginEnabled) && !bearer && !input.session) return { ok: false, status: 401, message: 'Unauthorized: sign in or send the access token' }
	return { ok: true }
}
