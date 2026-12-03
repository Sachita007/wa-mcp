import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from '../src/cli/args.ts'
import { isCompiledMain, selfCommand } from '../src/cli/runtime.ts'
import { buildServiceArgv, launchdPlist, schtasksCommandLine, schtasksCreateArgs, systemdUnit } from '../src/service/index.ts'
import { acquireLock, isStale, lockPath, parseLock, releaseLock } from '../src/service/lock.ts'
import { checkBearer, gateRequest, hostAllowed, originAllowed, tokenRequired } from '../src/web/security.ts'
import { SETUP_PAGE } from '../src/web/page.ts'
import { buildSnippets, formatSnippets } from '../src/web/snippets.ts'

const tmp = mkdtempSync(join(tmpdir(), 'wa-mcp-test-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

test('argv parsing', () => {
	const p = parseArgs(['serve', '--port', '8080', '--host=0.0.0.0', '--no-open', '--data-dir', '/x', '--token', 'abc'])
	expect(p.command).toBe('serve')
	expect(p.flags).toMatchObject({ port: 8080, host: '0.0.0.0', noOpen: true, dataDir: '/x', token: 'abc' })
	expect(p.errors).toEqual([])
	expect(parseArgs([]).command).toBeNull()
	expect(parseArgs(['pair', '919876543210']).positionals).toEqual(['919876543210'])
	expect(parseArgs(['service', 'install']).positionals).toEqual(['install'])
	expect(parseArgs(['--port', 'nope']).errors.length).toBe(1)
	expect(parseArgs(['--bogus']).errors[0]).toContain('unknown')
	expect(parseArgs(['--port']).errors[0]).toContain('needs a value')
	expect(parseArgs(['--version']).command).toBe('version')
	expect(parseArgs(['-h']).flags.help).toBe(true)
})

test('compiled detection and self command', () => {
	expect(isCompiledMain('/$bunfs/root/wa-mcp')).toBe(true)
	expect(isCompiledMain('B:/~BUN/root/wa-mcp.exe')).toBe(true)
	expect(isCompiledMain('/home/me/wa-mcp/src/index.ts')).toBe(false)
	expect(selfCommand({ compiled: true, execPath: '/usr/bin/wa-mcp' })).toEqual({ command: '/usr/bin/wa-mcp', args: [], compiled: true })
	const dev = selfCommand({ compiled: false, execPath: '/usr/bin/bun', main: '/repo/src/index.ts' })
	expect(dev.args).toEqual(['run', '/repo/src/index.ts'])
})

test('systemd / launchd / schtasks generation', () => {
	const spec = { argv: buildServiceArgv({ command: '/opt/my apps/wa-mcp', args: [] }, '/home/u/.wa-mcp', { port: 9000 }), dataDir: '/home/u/.wa-mcp' }
	expect(spec.argv).toEqual(['/opt/my apps/wa-mcp', 'serve', '--no-open', '--data-dir', '/home/u/.wa-mcp', '--port', '9000'])
	const unit = systemdUnit(spec)
	expect(unit).toContain('ExecStart="/opt/my apps/wa-mcp" serve --no-open --data-dir /home/u/.wa-mcp --port 9000')
	expect(unit).toContain('Restart=on-failure')
	expect(unit).toContain('WantedBy=default.target')
	const plist = launchdPlist({ argv: ['/a/b&c', 'serve'], dataDir: '/d' }, '/d/log')
	expect(plist).toContain('<string>/a/b&amp;c</string>')
	expect(plist).toContain('<key>RunAtLoad</key><true/>')
	expect(plist).toContain('<key>KeepAlive</key><true/>')
	const args = schtasksCreateArgs({ argv: ['C:\\Program Files\\wa-mcp.exe', 'serve', '--no-open'], dataDir: 'C:\\d' })
	expect(args).toEqual(['/Create', '/TN', 'wa-mcp', '/SC', 'ONLOGON', '/TR', '"C:\\Program Files\\wa-mcp.exe" serve --no-open', '/RL', 'LIMITED', '/F'])
	expect(schtasksCommandLine({ argv: ['a', 'b c'], dataDir: '' })).toBe('a "b c"')
})

test('config snippets: compiled vs dev, token', () => {
	const compiled = buildSnippets({ url: 'http://127.0.0.1:7777/mcp', self: { command: '/usr/local/bin/wa-mcp', args: [], compiled: true } })
	expect(compiled.claude_code_http).toBe('claude mcp add --transport http --scope user wa-mcp http://127.0.0.1:7777/mcp')
	expect(compiled.claude_code_stdio).toBe('claude mcp add --scope user wa-mcp -- /usr/local/bin/wa-mcp stdio')
	expect(JSON.parse(compiled.claude_desktop).mcpServers['wa-mcp']).toEqual({ command: '/usr/local/bin/wa-mcp', args: ['stdio'] })
	expect(compiled.codex_toml).toContain('[mcp_servers.wa-mcp]')
	expect(compiled.codex_toml).toContain('args = ["stdio"]')
	expect(compiled.codex_http_toml).toContain('url = "http://127.0.0.1:7777/mcp"')
	expect(JSON.parse(compiled.cursor).mcpServers['wa-mcp'].url).toBe('http://127.0.0.1:7777/mcp')
	const dev = buildSnippets({ url: 'http://h:1/mcp', self: { command: '/usr/bin/bun', args: ['run', '/r/src/index.ts'], compiled: false }, token: 'T', dataDir: '/data' })
	expect(dev.claude_code_stdio).toBe('claude mcp add --scope user wa-mcp -- /usr/bin/bun run /r/src/index.ts stdio --data-dir /data')
	expect(dev.claude_code_http).toContain('--header "Authorization: Bearer T"')
	expect(JSON.parse(dev.cursor).mcpServers['wa-mcp'].headers.Authorization).toBe('Bearer T')
	expect(dev.codex_http_toml).toContain('http_headers')
	expect(formatSnippets(dev, 'cursor')).toContain('mcpServers')
	expect(() => formatSnippets(dev, 'nope')).toThrow()
})

test('host / origin / token checks', () => {
	for (const h of ['localhost:7777', '127.0.0.1:7777', '[::1]:7777', 'LOCALHOST']) expect(hostAllowed(h, '127.0.0.1')).toBe(true)
	expect(hostAllowed('evil.com', '127.0.0.1')).toBe(false)
	expect(hostAllowed('evil.com:7777', '127.0.0.1')).toBe(false)
	expect(hostAllowed(null, '127.0.0.1')).toBe(false)
	expect(hostAllowed('anything.lan', '0.0.0.0')).toBe(true)
	expect(originAllowed(undefined, 'localhost:7777')).toBe(true)
	expect(originAllowed('http://localhost:7777', 'localhost:7777')).toBe(true)
	expect(originAllowed('http://evil.com', 'localhost:7777')).toBe(false)
	expect(originAllowed('null', 'localhost:7777')).toBe(false)
	expect(tokenRequired('127.0.0.1', {})).toBe(false)
	expect(tokenRequired('0.0.0.0', {})).toBe(true)
	expect(tokenRequired('127.0.0.1', { WA_MCP_REQUIRE_TOKEN: '1' })).toBe(true)
	expect(checkBearer('Bearer abc', 'abc')).toBe(true)
	expect(checkBearer('Bearer abd', 'abc')).toBe(false)
	expect(checkBearer(null, 'abc')).toBe(false)
	const base = { method: 'GET', path: '/api/status', host: '127.0.0.1:7777', origin: null, auth: null, boundHost: '127.0.0.1', token: 'T', requireToken: false }
	expect(gateRequest(base).ok).toBe(true)
	expect(gateRequest({ ...base, host: 'evil.com' })).toMatchObject({ ok: false, status: 403 })
	expect(gateRequest({ ...base, method: 'POST', origin: 'http://evil.com' })).toMatchObject({ ok: false, status: 403 })
	expect(gateRequest({ ...base, requireToken: true })).toMatchObject({ ok: false, status: 401 })
	expect(gateRequest({ ...base, requireToken: true, auth: 'Bearer T' }).ok).toBe(true)
	expect(gateRequest({ ...base, requireToken: true, path: '/' }).ok).toBe(true)
	expect(gateRequest({ ...base, requireToken: true, path: '/mcp' })).toMatchObject({ ok: false, status: 401 })
})

test('lock file stale detection', () => {
	expect(isStale(null)).toBe(true)
	expect(isStale({ pid: 999, port: 1, mode: 'daemon', started_at: 0 }, () => false)).toBe(true)
	expect(isStale({ pid: 999, port: 1, mode: 'daemon', started_at: 0 }, () => true, 1)).toBe(false)
	expect(isStale({ pid: 999, port: 1, mode: 'daemon', started_at: 0, host: 'h1' }, () => true, 1, 'h1')).toBe(false)
	expect(isStale({ pid: 999, port: 1, mode: 'daemon', started_at: 0, host: 'old-container' }, () => true, 1, 'h1')).toBe(true)
	expect(parseLock('garbage')).toBeNull()
	expect(parseLock('{"pid":5,"port":7777,"mode":"daemon"}')?.port).toBe(7777)
	// stale lock (dead pid) is replaced; live foreign pid (parent) blocks
	writeFileSync(lockPath(tmp), JSON.stringify({ pid: 2 ** 22 + 12345, port: 1, mode: 'daemon', started_at: 1 }))
	expect(acquireLock(tmp, { port: 7777, mode: 'daemon' })).toBeNull()
	writeFileSync(lockPath(tmp), JSON.stringify({ pid: process.ppid, port: 1, mode: 'daemon', started_at: 1 }))
	expect(acquireLock(tmp, { port: 7777, mode: 'daemon' })?.pid).toBe(process.ppid)
	releaseLock(tmp) // not ours -> kept
	expect(acquireLock(tmp, { port: 7777, mode: 'daemon' })?.pid).toBe(process.ppid)
})

test('setup page is self-contained', () => {
	expect(SETUP_PAGE).toContain('/api/status')
	expect(SETUP_PAGE).not.toMatch(/https?:\/\/(?!127)/)
	expect(SETUP_PAGE).not.toContain('${')
})
