import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { openDb } = await import('../src/db/index.ts')
openDb(':memory:')
const auth = await import('../src/web/auth.ts')
const { gateRequest } = await import('../src/web/security.ts')
const { publicUrl } = await import('../src/config.ts')
const { clientIp } = await import('../src/web/server.ts')

const tmp = mkdtempSync(join(tmpdir(), 'wa-mcp-auth-'))
afterAll(() => {
	auth.__setPasswordHashForTests(undefined)
	rmSync(tmp, { recursive: true, force: true })
})

test('password hash comes from env or file; never plaintext', () => {
	auth.__setPasswordHashForTests(undefined)
	expect(auth.passwordHash({})).toBeNull()
	expect(auth.passwordHash({ WA_MCP_PASSWORD_HASH: ' $argon2id$x ' })).toBe('$argon2id$x')
	const f = join(tmp, 'hash')
	writeFileSync(f, '$argon2id$fromfile\n')
	expect(auth.passwordHash({ WA_MCP_PASSWORD_HASH_FILE: f })).toBe('$argon2id$fromfile')
	expect(() => auth.passwordHash({ WA_MCP_PASSWORD_HASH_FILE: join(tmp, 'missing') })).toThrow('not found')
	expect(auth.passwordHash({ WA_MCP_PASSWORD: 'plain' } as Record<string, string>)).toBeNull()
})

test('verify password and sessions', async () => {
	const h = await auth.hashPassword('correct horse battery')
	auth.__setPasswordHashForTests(h)
	expect(auth.loginEnabled()).toBe(true)
	expect(await auth.verifyPassword('correct horse battery')).toBe(true)
	expect(await auth.verifyPassword('wrong')).toBe(false)
	expect(await auth.verifyPassword('')).toBe(false)

	const now = 1_800_000_000_000
	const s = auth.issueSession(now)
	expect(auth.verifySession(s.value, now + 1000)).toBe(true)
	expect(auth.verifySession(s.value, s.expires)).toBe(false) // expired
	const [exp, nonce, sig] = s.value.split('.')
	expect(auth.verifySession(`${Number(exp) + 1}.${nonce}.${sig}`, now)).toBe(false) // tampered expiry
	expect(auth.verifySession('garbage', now)).toBe(false)
	expect(auth.verifySession(null, now)).toBe(false)

	// password change signs everyone out
	auth.__setPasswordHashForTests(await auth.hashPassword('another password!'))
	expect(auth.verifySession(s.value, now + 1000)).toBe(false)
	// secret rotation too
	const s2 = auth.issueSession(now)
	auth.rotateSessionSecret()
	expect(auth.verifySession(s2.value, now + 1000)).toBe(false)
	// login disabled => no session is valid
	const s3 = auth.issueSession(now)
	auth.__setPasswordHashForTests(null)
	expect(auth.verifySession(s3.value, now + 1000)).toBe(false)
})

test('cookies', () => {
	expect(auth.readCookie('a=1; wa_mcp_session=abc.def.ghi; b=2', 'wa_mcp_session')).toBe('abc.def.ghi')
	expect(auth.readCookie('a=1', 'wa_mcp_session')).toBeNull()
	const c = auth.sessionCookie('v', Date.UTC(2030, 0, 1), true)
	expect(c).toContain('HttpOnly')
	expect(c).toContain('SameSite=Strict')
	expect(c).toContain('Secure')
	expect(auth.sessionCookie('v', 0, false)).not.toContain('Secure')
	expect(auth.clearSessionCookie(false)).toContain('Max-Age=0')
})

test('login limiter: per IP and overall, sliding window', () => {
	const l = new auth.LoginLimiter(3, 5, 60_000, 2)
	const t = 1_000_000
	expect(l.retryAfter('a', t)).toBe(0)
	l.fail('a', t)
	l.fail('a', t + 1)
	expect(l.retryAfter('a', t + 2)).toBe(0)
	l.fail('a', t + 2)
	expect(l.retryAfter('a', t + 3)).toBeGreaterThan(0)
	expect(l.retryAfter('b', t + 3)).toBe(0)
	expect(l.retryAfter('a', t + 60_001)).toBe(0) // window passed
	l.success('a')
	// overall cap
	const g = new auth.LoginLimiter(10, 3, 60_000)
	g.fail('x', t)
	g.fail('y', t)
	g.fail('z', t)
	expect(g.retryAfter('new', t + 1)).toBeGreaterThan(0)
})

test('gate: /api accepts session or bearer; /mcp only bearer', () => {
	const base = { method: 'GET', host: 'wa.example.com', origin: null, boundHost: '0.0.0.0', token: 'tok', requireToken: true, loginEnabled: true }
	expect(gateRequest({ ...base, path: '/api/status', auth: null, session: true }).ok).toBe(true)
	expect(gateRequest({ ...base, path: '/api/status', auth: null, session: false }).ok).toBe(false)
	expect(gateRequest({ ...base, path: '/api/status', auth: 'Bearer tok', session: false }).ok).toBe(true)
	expect(gateRequest({ ...base, path: '/mcp', auth: null, session: true }).ok).toBe(false)
	expect(gateRequest({ ...base, path: '/mcp', auth: 'Bearer tok', session: false }).ok).toBe(true)
	expect(gateRequest({ ...base, path: '/', auth: null, session: false }).ok).toBe(true) // server shows the login page
	// login enabled on loopback still protects /api
	const lo = { ...base, host: '127.0.0.1:7777', boundHost: '127.0.0.1', requireToken: false }
	expect(gateRequest({ ...lo, path: '/api/status', auth: null, session: false }).ok).toBe(false)
	expect(gateRequest({ ...lo, path: '/api/status', auth: null, session: false, loginEnabled: false }).ok).toBe(true)
	// cross-origin POST login is refused
	expect(gateRequest({ ...base, method: 'POST', path: '/login', auth: null, origin: 'https://evil.test', session: false }).ok).toBe(false)
	expect(gateRequest({ ...base, method: 'POST', path: '/login', auth: null, origin: 'https://wa.example.com', session: false }).ok).toBe(true)
})

test('public URL and client IP', () => {
	expect(publicUrl({})).toBeNull()
	expect(publicUrl({ WA_MCP_PUBLIC_URL: 'https://wa.example.com/' })).toBe('https://wa.example.com')
	expect(() => publicUrl({ WA_MCP_PUBLIC_URL: 'ftp://x' })).toThrow()
	const req = new Request('http://x/', { headers: { 'x-real-ip': '203.0.113.9', 'x-forwarded-for': '198.51.100.1, 10.0.0.1' } })
	expect(clientIp(req, '172.17.0.1', true)).toBe('203.0.113.9')
	expect(clientIp(req, '172.17.0.1', false)).toBe('172.17.0.1')
	// X-Forwarded-For is client-controlled: never used
	expect(clientIp(new Request('http://x/', { headers: { 'x-forwarded-for': '198.51.100.1, 10.0.0.1' } }), '172.17.0.1', true)).toBe('172.17.0.1')
})
