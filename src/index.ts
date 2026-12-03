#!/usr/bin/env bun
import { existsSync } from 'node:fs'
import QRCode from 'qrcode'
import { parseArgs, type GlobalFlags } from './cli/args.ts'
import { appVersion, markDataDirCustom, selfCommand } from './cli/runtime.ts'
import { DEFAULT_HOST, DEFAULT_PORT, defaultsFilePath, ensureDirs, paths, removeInstallDefaults, setDataDir, writeInstallDefaults } from './config.ts'
import { bus } from './events.ts'
import { acquireLock, liveLock, releaseLock, readLock } from './service/lock.ts'
import { buildServiceArgv, serviceInstall, serviceStatus, serviceUninstall, stopRunningDaemon } from './service/index.ts'
import { formatSnippets, type Snippets } from './web/snippets.ts'

const HELP = `wa-mcp ${appVersion()} - WhatsApp MCP server

Usage: wa-mcp [command] [options]

Commands:
  (none)                 Start the server; show a QR code to link WhatsApp on first run
  serve                  Run the daemon (HTTP server at /mcp + setup page + WhatsApp)
  stdio                  MCP over stdio (bridges to a running daemon, else runs standalone)
  status [--json]        Show connection state (--json: machine-readable)
  pair <phone>           Link with a pairing code instead of a QR (phone with country code)
  stop                   Stop a running wa-mcp server for this data folder (a service may restart it)
  logout                 Unlink this device from WhatsApp
  config [client]        Print MCP config for: claude-code, claude-desktop, codex, cursor
  service install        Start automatically at login (systemd user unit / LaunchAgent / Windows Startup folder)
                         (also remembers --data-dir/--port/--host for later commands)
  service uninstall [--forget]|status
  hash-password          Read a password from stdin, print its hash for WA_MCP_PASSWORD_HASH (setup-page login)
  version | help

Options:
  --data-dir <dir>       Data folder (default ~/.wa-mcp, env WA_MCP_DATA_DIR)
  --port <n>             HTTP port (default ${DEFAULT_PORT}, env WA_MCP_PORT)
  --host <h>             Bind address (default ${DEFAULT_HOST}, env WA_MCP_HOST)
  --no-open              Do not open the browser
  --token <t>            Access token (default: generated; required when not bound to loopback)
  --show-token           With 'config': print the access token

Server environment (reverse proxy / Docker):
  WA_MCP_PASSWORD_HASH[_FILE]  Enable the setup-page login (hash from \`wa-mcp hash-password\`)
  WA_MCP_PUBLIC_URL            Public base URL, e.g. https://wa.example.com (MCP link + Secure cookie)
  WA_MCP_TRUST_PROXY=1         Use X-Real-IP from the proxy for login rate limiting
`

const out = (s: string) => process.stdout.write(s.endsWith('\n') ? s : s + '\n')
const err = (s: string) => process.stderr.write(s.endsWith('\n') ? s : s + '\n')

function die(msg: string, code = 1): never {
	err(msg)
	process.exit(code)
}

async function main() {
	const parsed = parseArgs(process.argv.slice(2))
	if (parsed.errors.length) die(parsed.errors.join('\n') + '\nRun `wa-mcp help` for usage.', 2)
	const f = parsed.flags
	if (f.dataDir) {
		setDataDir(f.dataDir)
		markDataDirCustom()
	}
	const cmd = parsed.command ?? (f.help ? 'help' : 'default')
	const host = f.host ?? DEFAULT_HOST
	const port = f.port ?? DEFAULT_PORT
	if (f.token) (await import('./web/server.ts')).setTokenOverride(f.token)

	switch (cmd) {
		case 'help':
			return out(HELP)
		case 'version':
			return out(appVersion())
		case 'default':
			return runServe(f, host, port, true)
		case 'serve':
			return runServe(f, host, port, false)
		case 'stdio':
			return runStdio(host, port, f)
		case 'status':
			return runStatus(host, port, f)
		case 'pair':
			return runPair(parsed.positionals[0], host, port, f)
		case 'stop': {
			const lock = liveLock(paths().dataDir)
			if (!lock || lock.mode !== 'daemon') return out(`No wa-mcp server is running for ${paths().dataDir}.`)
			if (!(await stopRunningDaemon(paths().dataDir))) die(`Could not stop pid ${lock.pid}.`)
			return out(`Stopped wa-mcp (pid ${lock.pid}).`)
		}
		case 'logout':
			return runLogout(host, port, f)
		case 'config':
			return runConfig(parsed.positionals[0], host, port, f)
		case 'service':
			return runService(parsed.positionals[0], f)
		case 'hash-password':
			return runHashPassword()
		default:
			die(`Unknown command: ${cmd}\n\n${HELP}`, 2)
	}
}

// ---------- helpers ----------
function authHeaders(f: GlobalFlags): Record<string, string> {
	const t = f.token ?? process.env.WA_MCP_TOKEN
	return t ? { Authorization: `Bearer ${t}` } : {}
}

function baseUrl(host: string, port: number) {
	const h = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host.includes(':') ? `[${host}]` : host
	return `http://${h}:${port}`
}

interface HealthInfo {
	ok: boolean
	app: string
	data_dir: string
	version: string
	state: string
}

/** Probe for a running wa-mcp daemon that uses OUR data dir. */
async function probeDaemon(host: string, port: number): Promise<HealthInfo | null> {
	try {
		const r = await fetch(`${baseUrl(host, port)}/health`, { signal: AbortSignal.timeout(1000) })
		if (!r.ok) return null
		const j = (await r.json()) as HealthInfo
		if (j?.app !== 'wa-mcp') return null
		if (j.data_dir !== paths().dataDir) return null
		return j
	} catch {
		return null
	}
}

/** Where might a daemon for this data dir be? lock file port first, then flags/defaults. */
async function findDaemon(host: string, port: number, f: GlobalFlags): Promise<{ health: HealthInfo; host: string; port: number } | null> {
	const lock = readLock(paths().dataDir)
	const tries: [string, number][] = []
	if (lock?.port && liveLock(paths().dataDir)) tries.push([f.host ?? (lock.port ? DEFAULT_HOST : host), lock.port])
	tries.push([host, port])
	for (const [h, p] of tries) {
		const health = await probeDaemon(h, p)
		if (health) return { health, host: h, port: p }
	}
	return null
}

async function printQr(qr: string) {
	err('\nScan this QR with WhatsApp > Settings > Linked devices > Link a device:\n')
	err(await QRCode.toString(qr, { type: 'terminal', small: true }))
}

function openBrowser(url: string) {
	try {
		const p = process.platform
		if (p === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return
		const cmd = p === 'darwin' ? ['open', url] : p === 'win32' ? ['cmd', '/c', 'start', '', url] : ['xdg-open', url]
		const proc = Bun.spawn(cmd, { stdout: 'ignore', stderr: 'ignore', stdin: 'ignore' })
		proc.exited.catch(() => {})
		proc.unref()
	} catch {}
}

function onShutdown(fn: () => Promise<void>) {
	let done = false
	const h = () => {
		if (done) return
		done = true
		const t = setTimeout(() => process.exit(1), 8000)
		fn()
			.catch(() => {})
			.finally(() => {
				clearTimeout(t)
				process.exit(0)
			})
	}
	process.on('SIGINT', h)
	process.on('SIGTERM', h)
	if (process.platform === 'win32') process.on('SIGBREAK', h)
}

// ---------- serve ----------
async function runServe(f: GlobalFlags, host: string, port: number, interactive: boolean) {
	const dirs = ensureDirs()
	const { startApp, stopApp, setAppMode, isLinked } = await import('./app.ts')
	const held = acquireLock(dirs.dataDir, { port, mode: 'daemon' })
	if (held) {
		const where = held.port ? ` at ${baseUrl(host, held.port)}` : ''
		if (interactive && held.mode === 'daemon' && held.port) {
			err(`wa-mcp is already running${where} (pid ${held.pid}).`)
			if (!f.noOpen) openBrowser(baseUrl(host, held.port))
			return
		}
		die(`Another wa-mcp (pid ${held.pid}, ${held.mode}) is already using ${dirs.dataDir}${where}. Stop it first.`)
	}
	const { startHttpServer } = await import('./web/server.ts')
	let handle: ReturnType<typeof startHttpServer>
	try {
		await startApp({ whatsapp: false }) // DB + background first so the token/DB exist before serving
		handle = startHttpServer({ host, port })
	} catch (e) {
		releaseLock(dirs.dataDir)
		const msg = (e as Error).message ?? String(e)
		die(/EADDRINUSE|in use/i.test(msg) ? `Port ${port} is already in use. Use --port <n> (or stop the other process).` : `Failed to start: ${msg}`)
	}
	setAppMode('daemon', `${handle.url}/mcp`)
	acquireLock(dirs.dataDir, { port: handle.port, mode: 'daemon' })
	const { wa } = await import('./wa/client.ts')
	const linked = isLinked()
	if (interactive && !linked) {
		let last = ''
		bus.on('connection.update', s => {
			if (s.state === 'qr' && s.qr && s.qr !== last) {
				last = s.qr
				printQr(s.qr).catch(() => {})
			}
			if (s.state === 'open' && s.me) err(`\nLinked as ${s.me.name ?? ''} (+${s.me.phone ?? '?'}).`)
		})
	}
	await wa.start().catch(e => err(`WhatsApp start failed: ${(e as Error).message}`))
	err(`wa-mcp ${appVersion()} running\n  Setup page: ${handle.url}/\n  MCP (HTTP): ${handle.url}/mcp\n  Data:       ${dirs.dataDir}\n  Tip: run \`wa-mcp config\` for ready-to-paste client config.`)
	if (interactive && !linked && !f.noOpen) openBrowser(handle.url + '/')
	onShutdown(async () => {
		await handle.stop().catch(() => {})
		await stopApp()
		releaseLock(dirs.dataDir)
	})
	process.on('exit', () => releaseLock(dirs.dataDir))
}

// ---------- stdio ----------
async function runStdio(host: string, port: number, f: GlobalFlags) {
	ensureDirs()
	const found = await findDaemon(host, port, f)
	if (found) return runBridge(found.host, found.port, f)

	// No daemon: run in-process.
	const dirs = paths()
	const { startApp, stopApp, setAppMode } = await import('./app.ts')
	const { runStdio: serveStdio } = await import('./mcp/server.ts')
	const held = acquireLock(dirs.dataDir, { port: null, mode: 'stdio' })
	if (held) err(`wa-mcp: another process (pid ${held.pid}) holds the WhatsApp session; starting without WhatsApp. Run \`wa-mcp serve\` once and use the bridge for full access.`)
	setAppMode('stdio')
	await startApp({ whatsapp: !held, background: !held })
	onShutdown(async () => {
		await stopApp()
		if (!held) releaseLock(dirs.dataDir)
	})
	await serveStdio()
	await stopApp()
	if (!held) releaseLock(dirs.dataDir)
	process.exit(0)
}

async function runBridge(host: string, port: number, f: GlobalFlags) {
	const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js')
	const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js')
	const stdio = new StdioServerTransport()
	const http = new StreamableHTTPClientTransport(new URL(`${baseUrl(host, port)}/mcp`), { requestInit: { headers: authHeaders(f) } })
	let closing = false
	const shutdown = async (code: number) => {
		if (closing) return
		closing = true
		await http.close().catch(() => {})
		await stdio.close().catch(() => {})
		process.exit(code)
	}
	const fail = (msg: unknown, e: unknown) => {
		err(`wa-mcp bridge: send failed: ${(e as Error).message}`)
		const id = (msg as { id?: string | number }).id
		if (id !== undefined) stdio.send({ jsonrpc: '2.0', id, error: { code: -32603, message: `wa-mcp daemon error: ${(e as Error).message}` } }).catch(() => {})
	}
	// Forward in order. Until the daemon has issued a session id (reply to `initialize`), wait for each send to
	// finish before the next, otherwise pipelined messages race ahead without the Mcp-Session-Id header.
	// Afterwards, only the dispatch is ordered; long tool calls run concurrently.
	let chain: Promise<void> = Promise.resolve()
	stdio.onmessage = msg => {
		chain = chain.then(() => {
			const p = http.send(msg).catch(e => fail(msg, e))
			return http.sessionId ? undefined : p
		})
	}
	http.onmessage = msg => {
		stdio.send(msg).catch(() => {})
	}
	stdio.onclose = () => void shutdown(0)
	http.onclose = () => void shutdown(0)
	stdio.onerror = e => err(`wa-mcp bridge (stdio): ${e.message}`)
	http.onerror = e => err(`wa-mcp bridge (http): ${e.message}`)
	onShutdown(() => shutdown(0))
	await http.start()
	await stdio.start()
	err(`wa-mcp: bridging stdio to daemon at ${baseUrl(host, port)}/mcp`)
}

// ---------- status ----------
async function runStatus(host: string, port: number, f: GlobalFlags) {
	ensureDirs()
	const found = await findDaemon(host, port, f)
	if (f.json) return runStatusJson(host, port, f, found)
	if (found) {
		try {
			const r = await fetch(`${baseUrl(found.host, found.port)}/api/status`, { headers: authHeaders(f), signal: AbortSignal.timeout(3000) })
			if (r.ok) {
				const s = (await r.json()) as {
					version: string
					connection: { state: string; me: { name: string | null; phone: string | null } | null; history_sync: { in_progress: boolean; messages_synced: number } }
					codex: { available: boolean; logged_in: boolean | null } | null
					mcp_url: string
				}
				out(`wa-mcp ${s.version} running at ${baseUrl(found.host, found.port)}`)
				out(`WhatsApp: ${s.connection.state}${s.connection.me ? ` as ${s.connection.me.name ?? ''} (+${s.connection.me.phone})` : ''}`)
				if (s.connection.history_sync.messages_synced) out(`History: ${s.connection.history_sync.messages_synced} messages${s.connection.history_sync.in_progress ? ' (syncing)' : ''}`)
				out(`Codex: ${!s.codex ? 'unknown' : !s.codex.available ? 'not installed' : s.codex.logged_in === false ? 'installed, not logged in (run `codex login`)' : 'ready'}`)
				out(`MCP: ${s.mcp_url}`)
				return
			}
			out(`wa-mcp is running at ${baseUrl(found.host, found.port)} (status needs --token: HTTP ${r.status})`)
			return
		} catch {}
	}
	const { isLinked } = await import('./app.ts')
	out('wa-mcp daemon: not running')
	out(`Data dir: ${paths().dataDir}`)
	out(`WhatsApp: ${isLinked() ? 'linked (session saved)' : 'not linked'}`)
	if (existsSync(paths().db)) {
		const { openDb, closeDb } = await import('./db/index.ts')
		const { getInternal } = await import('./settings.ts')
		const d = openDb()
		const me = getInternal<{ name: string | null; phone: string | null } | null>('me', null)
		if (me) out(`Account: ${me.name ?? ''} (+${me.phone})`)
		const n = (d.query('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n
		const c = (d.query('SELECT COUNT(*) AS n FROM chats').get() as { n: number }).n
		out(`Stored: ${n} messages in ${c} chats`)
		closeDb()
	}
	out('Start it with `wa-mcp` (or `wa-mcp service install` for autostart).')
}

async function runStatusJson(host: string, port: number, f: GlobalFlags, found: { health: HealthInfo; host: string; port: number } | null) {
	const result = {
		running: !!found,
		linked: false,
		state: found ? found.health.state : 'stopped',
		me: null as { name: string | null; number: string | null } | null,
		setup_url: `${baseUrl(found?.host ?? host, found?.port ?? port)}/`,
		mcp_url: `${baseUrl(found?.host ?? host, found?.port ?? port)}/mcp`,
		data_dir: paths().dataDir,
		codex: { available: false, logged_in: false },
	}
	if (found) {
		try {
			const r = await fetch(`${baseUrl(found.host, found.port)}/api/status`, { headers: authHeaders(f), signal: AbortSignal.timeout(3000) })
			if (r.ok) {
				const s = (await r.json()) as {
					connection: { state: string; me: { name: string | null; phone: string | null } | null }
					codex: { available: boolean; logged_in: boolean | null } | null
					mcp_url?: string
				}
				result.state = s.connection.state
				if (s.connection.me) result.me = { name: s.connection.me.name, number: s.connection.me.phone ? `+${s.connection.me.phone}` : null }
				if (s.codex) result.codex = { available: !!s.codex.available, logged_in: !!s.codex.logged_in }
				if (s.mcp_url) result.mcp_url = s.mcp_url
			}
		} catch {}
	}
	try {
		const { isLinked } = await import('./app.ts')
		result.linked = isLinked()
	} catch {}
	if (result.state === 'open') result.linked = true
	if (!result.me && existsSync(paths().db)) {
		try {
			const { openDb, closeDb } = await import('./db/index.ts')
			const { getInternal } = await import('./settings.ts')
			openDb()
			const me = getInternal<{ name: string | null; phone: string | null } | null>('me', null)
			closeDb()
			if (me) result.me = { name: me.name, number: me.phone ? `+${me.phone}` : null }
		} catch {}
	}
	out(JSON.stringify(result, null, 2))
}

// ---------- pair / logout ----------
const PAIR_HINT = 'On your phone: WhatsApp > Settings > Linked devices > Link a device > Link with phone number instead.'

async function runPair(phone: string | undefined, host: string, port: number, f: GlobalFlags) {
	if (!phone) die('Usage: wa-mcp pair <phone with country code>, e.g. wa-mcp pair 919876543210', 2)
	const dirs = ensureDirs()
	// A running daemon (e.g. the autostart service) owns the session: ask it for the code.
	const found = await findDaemon(host, port, f)
	if (found) {
		const base = baseUrl(found.host, found.port)
		const r = await fetch(`${base}/api/pair`, { method: 'POST', headers: { ...authHeaders(f), 'content-type': 'application/json' }, body: JSON.stringify({ phone }) })
		const body = (await r.json().catch(() => ({}))) as { code?: string; error?: string }
		if (!r.ok || !body.code) die(`Could not get a pairing code: ${body.error ?? `HTTP ${r.status}`}`)
		out(`\nPairing code: ${body.code}\n\n${PAIR_HINT}\nWaiting for you to enter it (up to 3 minutes)...`)
		for (let i = 0; i < 90; i++) {
			await new Promise(res => setTimeout(res, 2000))
			const st = (await fetch(`${base}/api/status`, { headers: authHeaders(f) })
				.then(x => x.json())
				.catch(() => null)) as { linked?: boolean; connection?: { state?: string } } | null
			if (st?.connection?.state === 'open') {
				out('Linked!')
				process.exit(0)
			}
		}
		die('Timed out waiting for pairing. Run the command again for a new code.')
	}
	const held = acquireLock(dirs.dataDir, { port: null, mode: 'cli' })
	if (held) die(`wa-mcp is already running (pid ${held.pid}). Open its setup page instead${held.port ? ` (http://127.0.0.1:${held.port}/)` : ''}.`)
	const { startApp, stopApp, setAppMode, isLinked } = await import('./app.ts')
	const { wa } = await import('./wa/client.ts')
	if (isLinked()) {
		releaseLock(dirs.dataDir)
		die('Already linked. Run `wa-mcp logout` first to link a different account.')
	}
	setAppMode('cli')
	await startApp({ whatsapp: false, background: false })
	let done: (ok: boolean) => void
	const finished = new Promise<boolean>(r => (done = r))
	bus.on('connection.update', s => {
		if (s.state === 'open') done(true)
	})
	await wa.start({ pairingPhone: phone })
	try {
		const code = await wa.requestPairingCode(phone)
		out(`\nPairing code: ${code}\n\n${PAIR_HINT}\nWaiting for you to enter it (up to 3 minutes)...`)
		const ok = await Promise.race([finished, new Promise<boolean>(r => setTimeout(() => r(false), 180_000))])
		if (ok) {
			out('Linked! Giving WhatsApp a few seconds to finish syncing...')
			await new Promise(r => setTimeout(r, 5000))
		} else err('Timed out waiting for pairing.')
		await stopApp()
		releaseLock(dirs.dataDir)
		process.exit(ok ? 0 : 1)
	} catch (e) {
		await stopApp()
		releaseLock(dirs.dataDir)
		die((e as Error).message)
	}
}

async function runLogout(host: string, port: number, f: GlobalFlags) {
	const dirs = ensureDirs()
	const found = await findDaemon(host, port, f)
	if (found) {
		const r = await fetch(`${baseUrl(found.host, found.port)}/api/logout`, { method: 'POST', headers: authHeaders(f) })
		if (!r.ok) die(`Logout failed: HTTP ${r.status}`)
		return out('Logged out.')
	}
	const held = liveLock(dirs.dataDir)
	if (held) die(`wa-mcp is running (pid ${held.pid}) but not reachable; stop it first.`)
	const { startApp, stopApp, setAppMode, isLinked } = await import('./app.ts')
	if (!isLinked()) return out('Not linked.')
	const { wa } = await import('./wa/client.ts')
	setAppMode('cli')
	await startApp({ whatsapp: false, background: false })
	await wa.start()
	for (let i = 0; i < 40 && wa.status().state !== 'open'; i++) await new Promise(r => setTimeout(r, 500))
	await wa.logout()
	await stopApp()
	out('Logged out and local session deleted.')
	process.exit(0)
}

// ---------- config ----------
async function runConfig(client: string | undefined, host: string, port: number, f: GlobalFlags) {
	ensureDirs()
	const { openDb, closeDb } = await import('./db/index.ts')
	openDb()
	const { snippetsFor, getAccessToken } = await import('./web/server.ts')
	const { tokenRequired } = await import('./web/security.ts')
	const found = await findDaemon(host, port, f)
	const h = found?.host ?? host
	const p = found?.port ?? port
	let s: Snippets = snippetsFor(h, p)
	const token = getAccessToken()
	const need = tokenRequired(h)
	closeDb()
	try {
		out(formatSnippets(s, client))
	} catch (e) {
		die((e as Error).message, 2)
	}
	if (need) out(`# Access token required (sent as "Authorization: Bearer <token>"); included above. Show with --show-token.`)
	if (f.showToken) out(`Access token: ${token}`)
	else if (!need) out(`# Loopback only: no token needed. (token for remote use: wa-mcp config --show-token)`)
}

// ---------- hash-password ----------
async function runHashPassword() {
	if (process.stdin.isTTY) err('Type the password, then press Enter (it will be visible; pipe it in to avoid that):')
	const text = await new Response(Bun.stdin.stream()).text()
	const password = text.replace(/\r?\n$/, '')
	if (password.length < 12) die('Use a password of at least 12 characters.', 2)
	const { hashPassword } = await import('./web/auth.ts')
	out(await hashPassword(password))
}

// ---------- service ----------
async function runService(sub: string | undefined, f: GlobalFlags) {
	try {
		if (sub === 'install') {
			const dataDir = ensureDirs().dataDir
			const port = f.port ?? DEFAULT_PORT
			const host = f.host ?? DEFAULT_HOST
			const argv = buildServiceArgv(selfCommand(), dataDir, { port, host: host === '127.0.0.1' ? undefined : host })
			// Remember the choices so later `wa-mcp status/pair/config/stdio` (no flags) talk to this install.
			const self = selfCommand()
			const file = writeInstallDefaults({ data_dir: dataDir, port, host, ...(self.compiled ? { bin: self.command } : {}) })
			out(await serviceInstall({ argv, dataDir, path: process.env.PATH }))
			out(`Saved defaults (data dir, port) to ${file}`)
		} else if (sub === 'uninstall') {
			out(await serviceUninstall())
			if (f.forget) {
				removeInstallDefaults()
				out(`Removed ${defaultsFilePath()}`)
			}
		}
		else if (sub === 'status') out(await serviceStatus())
		else die('Usage: wa-mcp service install|uninstall|status', 2)
	} catch (e) {
		die((e as Error).message)
	}
}

main().catch(e => {
	err(`wa-mcp: ${(e as Error).stack ?? e}`)
	process.exit(1)
})
