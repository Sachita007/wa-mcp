import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { getInternal, setInternal } from '../settings.ts'

/**
 * Password login for the setup page (for servers reachable from the internet).
 *
 * Enabled when a password hash is configured:
 *   WA_MCP_PASSWORD_HASH       an argon2id/bcrypt hash from `wa-mcp hash-password`
 *   WA_MCP_PASSWORD_HASH_FILE  or a file holding that hash (Docker secret; avoids `$` escaping in env files)
 * Plaintext passwords are never read from config.
 *
 * A successful login sets an HttpOnly, SameSite=Strict cookie: `<expiryMs>.<nonce>.<hmac>`.
 * The HMAC key mixes a random server secret with the password hash, so changing the password signs everyone out.
 * The browser page uses the cookie for /api/*; MCP clients keep using the bearer token on /mcp.
 */

export const SESSION_COOKIE = 'wa_mcp_session'
export const SESSION_TTL_MS = 30 * 24 * 60 * 60_000

let hashOverride: string | null | undefined
/** Tests only. undefined = read the environment again. */
export function __setPasswordHashForTests(h: string | null | undefined) {
	hashOverride = h
}

let cached: { value: string | null } | null = null
/** Read and validate the configured hash once (call at startup so a bad config fails fast). */
export function loadPasswordHash(): string | null {
	if (hashOverride !== undefined) return hashOverride
	if (!cached) cached = { value: passwordHash() }
	return cached.value
}

/** Parse the hash configuration from the environment (uncached). */
export function passwordHash(env: Record<string, string | undefined> = process.env): string | null {
	if (hashOverride !== undefined && env === process.env) return hashOverride
	const direct = env.WA_MCP_PASSWORD_HASH?.trim()
	if (direct) return direct
	const file = env.WA_MCP_PASSWORD_HASH_FILE?.trim()
	if (file) {
		if (!existsSync(file)) throw new Error(`WA_MCP_PASSWORD_HASH_FILE not found: ${file}`)
		let h: string
		try {
			h = readFileSync(file, 'utf8').trim()
		} catch (err) {
			throw new Error(`Cannot read WA_MCP_PASSWORD_HASH_FILE ${file} (the container runs as uid 1000): ${(err as Error).message}`, { cause: err })
		}
		if (!h) throw new Error(`WA_MCP_PASSWORD_HASH_FILE is empty: ${file}`)
		return h
	}
	return null
}

export function loginEnabled(): boolean {
	return !!loadPasswordHash()
}

export async function verifyPassword(password: string): Promise<boolean> {
	const h = loadPasswordHash()
	if (!h || !password) return false
	try {
		return await Bun.password.verify(password, h)
	} catch {
		return false
	}
}

export function hashPassword(password: string): Promise<string> {
	return Bun.password.hash(password, { algorithm: 'argon2id' })
}

function sessionSecret(): string {
	let s = getInternal<string | null>('session_secret', null)
	if (!s) {
		s = randomBytes(32).toString('hex')
		setInternal('session_secret', s)
	}
	return s
}

/** Sign everyone out (new secret). */
export function rotateSessionSecret() {
	setInternal('session_secret', randomBytes(32).toString('hex'))
}

function sessionKey(): Buffer {
	return createHash('sha256').update(sessionSecret()).update('|').update(loadPasswordHash() ?? '').digest()
}

function sign(payload: string): string {
	return createHmac('sha256', sessionKey()).update(payload).digest('base64url')
}

export function issueSession(now = Date.now()): { value: string; expires: number } {
	const expires = now + SESSION_TTL_MS
	const payload = `${expires}.${randomBytes(16).toString('base64url')}`
	return { value: `${payload}.${sign(payload)}`, expires }
}

export function verifySession(value: string | null | undefined, now = Date.now()): boolean {
	if (!value || !loginEnabled()) return false
	const parts = value.split('.')
	if (parts.length !== 3) return false
	const [exp, nonce, sig] = parts as [string, string, string]
	const expires = Number(exp)
	if (!Number.isSafeInteger(expires) || expires <= now) return false
	const want = Buffer.from(sign(`${exp}.${nonce}`))
	const got = Buffer.from(sig)
	return want.length === got.length && timingSafeEqual(want, got)
}

export function readCookie(header: string | null | undefined, name: string): string | null {
	if (!header) return null
	for (const part of header.split(';')) {
		const i = part.indexOf('=')
		if (i < 0) continue
		if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim()
	}
	return null
}

export function sessionCookie(value: string, expires: number, secure: boolean): string {
	return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Expires=${new Date(expires).toUTCString()}${secure ? '; Secure' : ''}`
}

export function clearSessionCookie(secure: boolean): string {
	return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`
}

/**
 * Failed-login limiter: per client IP and overall, in a sliding window. Bounded memory.
 */
export class LoginLimiter {
	private perIp = new Map<string, number[]>()
	private all: number[] = []
	constructor(
		private readonly maxPerIp = 5,
		private readonly maxTotal = 30,
		private readonly windowMs = 15 * 60_000,
		private readonly maxIps = 1000
	) {}

	private prune(list: number[], now: number): number[] {
		return list.filter(t => now - t < this.windowMs)
	}

	/** Seconds to wait before another attempt is allowed, or 0. */
	retryAfter(ip: string, now = Date.now()): number {
		this.all = this.prune(this.all, now)
		const mine = this.prune(this.perIp.get(ip) ?? [], now)
		if (mine.length) this.perIp.set(ip, mine)
		else this.perIp.delete(ip)
		const oldest = mine.length >= this.maxPerIp ? mine[0]! : this.all.length >= this.maxTotal ? this.all[0]! : null
		return oldest === null ? 0 : Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000))
	}

	/** Record an attempt (call BEFORE verifying, so parallel requests all count); success() clears it. */
	fail(ip: string, now = Date.now()) {
		this.all.push(now)
		if (this.all.length > this.maxTotal * 2) this.all = this.prune(this.all, now)
		if (!this.perIp.has(ip) && this.perIp.size >= this.maxIps) {
			const first = this.perIp.keys().next().value
			if (first !== undefined) this.perIp.delete(first)
		}
		const mine = this.perIp.get(ip) ?? []
		mine.push(now)
		this.perIp.set(ip, mine.slice(-this.maxPerIp))
	}

	success(ip: string) {
		this.perIp.delete(ip)
	}
}
