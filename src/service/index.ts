import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { paths } from '../config.ts'
import { pidAlive, readLock } from './lock.ts'

export interface ServiceSpec {
	/** full argv: executable first */
	argv: string[]
	dataDir: string
	/** PATH to give the service (so `codex` etc. are found at boot). Defaults to the installer's PATH. */
	path?: string
}

const UNIT_NAME = 'wa-mcp.service'
const PLIST_LABEL = 'com.wa-mcp'
const TASK_NAME = 'wa-mcp'

// ---------- pure generators ----------
export function systemdQuote(s: string): string {
	const esc = s.replace(/%/g, '%%') // '%' starts a systemd specifier everywhere
	return /^[\w@%+=:,./-]+$/.test(esc) ? esc : `"${esc.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

export function systemdUnit(spec: ServiceSpec): string {
	return `[Unit]
Description=wa-mcp WhatsApp MCP server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${spec.argv.map(systemdQuote).join(' ')}
Restart=on-failure
RestartSec=5
Environment=${systemdQuote(`WA_MCP_DATA_DIR=${spec.dataDir}`)}${spec.path ? `\nEnvironment=${systemdQuote(`PATH=${spec.path}`)}` : ''}

[Install]
WantedBy=default.target
`
}

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export function launchdPlist(spec: ServiceSpec, logPath: string): string {
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${PLIST_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${spec.argv.map(a => `    <string>${xml(a)}</string>`).join('\n')}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>WA_MCP_DATA_DIR</key><string>${xml(spec.dataDir)}</string>${spec.path ? `\n    <key>PATH</key><string>${xml(spec.path)}</string>` : ''}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardErrorPath</key><string>${xml(logPath)}</string>
  <key>StandardOutPath</key><string>${xml(logPath)}</string>
</dict>
</plist>
`
}

/**
 * Windows autostart: a VBScript in the user's Startup folder that launches the server hidden (no console window,
 * no admin rights needed — unlike Task Scheduler logon triggers). Output is appended to <dataDir>\\wa-mcp.log.
 */
export function windowsStartupVbs(spec: ServiceSpec, logPath: string): string {
	const q = (a: string) => `"${a}"`
	// cmd /c ""exe" args >> "log" 2>&1"  — cmd strips the outer quotes
	const inner = `${spec.argv.map(q).join(' ')} >> ${q(logPath)} 2>&1`
	const cmd = `cmd /c "${inner}"`
	const vbsLiteral = `"${cmd.replace(/"/g, '""')}"`
	return [
		"' wa-mcp autostart (created by 'wa-mcp service install'; remove with 'wa-mcp service uninstall')",
		'Set sh = CreateObject("WScript.Shell")',
		...(spec.path ? [`sh.Environment("PROCESS")("PATH") = "${spec.path.replace(/"/g, '""')}"`] : []),
		`sh.Environment("PROCESS")("WA_MCP_DATA_DIR") = "${spec.dataDir.replace(/"/g, '""')}"`,
		`sh.Run ${vbsLiteral}, 0, False`,
		''
	].join('\r\n')
}

/** Value for schtasks /TR: the whole command line as ONE string. */
export function schtasksCommandLine(spec: ServiceSpec): string {
	return spec.argv.map(a => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)).join(' ')
}

export function schtasksCreateArgs(spec: ServiceSpec): string[] {
	return ['/Create', '/TN', TASK_NAME, '/SC', 'ONLOGON', '/TR', schtasksCommandLine(spec), '/RL', 'LIMITED', '/F']
}

export function buildServiceArgv(self: { command: string; args: string[] }, dataDir: string, extra: { port?: number; host?: string } = {}): string[] {
	return [self.command, ...self.args, 'serve', '--no-open', '--data-dir', dataDir, ...(extra.port ? ['--port', String(extra.port)] : []), ...(extra.host ? ['--host', extra.host] : [])]
}

// ---------- side-effecting ----------
async function run(cmd: string[]): Promise<{ code: number; out: string }> {
	try {
		const p = Bun.spawn(cmd, { stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' })
		const [o, e] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
		return { code: await p.exited, out: (o + e).trim() }
	} catch (err) {
		return { code: 127, out: (err as Error).message }
	}
}

const unitPath = () => join(homedir(), '.config', 'systemd', 'user', UNIT_NAME)
const plistPath = () => join(homedir(), 'Library', 'LaunchAgents', `${PLIST_LABEL}.plist`)
const startupDir = () => join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup')
const vbsPath = () => join(startupDir(), 'wa-mcp.vbs')
const uid = () => (process.getuid ? process.getuid() : 501)

export async function serviceInstall(spec: ServiceSpec): Promise<string> {
	if (process.platform === 'linux') {
		const p = unitPath()
		mkdirSync(dirname(p), { recursive: true })
		writeFileSync(p, systemdUnit(spec))
		await run(['systemctl', '--user', 'daemon-reload'])
		const r = await run(['systemctl', '--user', 'enable', '--now', UNIT_NAME])
		if (r.code !== 0) throw new Error(`systemctl failed: ${r.out}`)
		return `Installed ${p} and started it.\nTo keep it running without being logged in: loginctl enable-linger $USER\nLogs: journalctl --user -u wa-mcp -f`
	}
	if (process.platform === 'darwin') {
		const p = plistPath()
		mkdirSync(dirname(p), { recursive: true })
		const log = join(spec.dataDir, 'wa-mcp.log')
		mkdirSync(spec.dataDir, { recursive: true })
		writeFileSync(p, launchdPlist(spec, log))
		await run(['launchctl', 'bootout', `gui/${uid()}/${PLIST_LABEL}`])
		let r = await run(['launchctl', 'bootstrap', `gui/${uid()}`, p])
		if (r.code !== 0) r = await run(['launchctl', 'load', '-w', p])
		if (r.code !== 0) throw new Error(`launchctl failed: ${r.out}`)
		return `Installed ${p} and started it. Logs: ${log}`
	}
	if (process.platform === 'win32') {
		await run(['schtasks', '/Delete', '/TN', TASK_NAME, '/F']) // remove task from older versions, if any
		const p = vbsPath()
		const log = join(spec.dataDir, 'wa-mcp.log')
		mkdirSync(dirname(p), { recursive: true })
		mkdirSync(spec.dataDir, { recursive: true })
		writeFileSync(p, windowsStartupVbs(spec, log))
		await stopRunningDaemon(spec.dataDir)
		const r = await run(['wscript.exe', '//B', '//Nologo', p])
		if (r.code !== 0) throw new Error(`could not start ${p}: ${r.out}`)
		return `Installed ${p} (starts hidden at logon) and started it. Logs: ${log}`
	}
	throw new Error(`Autostart is not supported on ${process.platform}`)
}

/** Stop a daemon that holds the lock for dataDir (Windows has no service manager to do it for us). */
export async function stopRunningDaemon(dataDir: string): Promise<boolean> {
	const lock = readLock(dataDir)
	if (!lock || lock.mode !== 'daemon' || !pidAlive(lock.pid) || lock.pid === process.pid) return false
	try {
		process.kill(lock.pid)
	} catch {
		return false
	}
	for (let i = 0; i < 50 && pidAlive(lock.pid); i++) await Bun.sleep(100)
	return true
}

export async function serviceUninstall(): Promise<string> {
	if (process.platform === 'linux') {
		await run(['systemctl', '--user', 'disable', '--now', UNIT_NAME])
		rmSync(unitPath(), { force: true })
		await run(['systemctl', '--user', 'daemon-reload'])
		return 'Service removed.'
	}
	if (process.platform === 'darwin') {
		const p = plistPath()
		const r = await run(['launchctl', 'bootout', `gui/${uid()}/${PLIST_LABEL}`])
		if (r.code !== 0) await run(['launchctl', 'unload', '-w', p])
		rmSync(p, { force: true })
		return 'Service removed.'
	}
	if (process.platform === 'win32') {
		const had = existsSync(vbsPath())
		rmSync(vbsPath(), { force: true })
		const task = await run(['schtasks', '/Delete', '/TN', TASK_NAME, '/F'])
		const stopped = await stopRunningDaemon(paths().dataDir)
		if (!had && task.code !== 0 && !stopped) return 'Nothing to remove.'
		return `Autostart removed${stopped ? ' and the running server stopped' : ''}.`
	}
	throw new Error(`Autostart is not supported on ${process.platform}`)
}

export async function serviceStatus(): Promise<string> {
	if (process.platform === 'linux') {
		if (!existsSync(unitPath())) return 'Not installed.'
		const r = await run(['systemctl', '--user', 'is-active', UNIT_NAME])
		const en = await run(['systemctl', '--user', 'is-enabled', UNIT_NAME])
		return `Installed (${unitPath()}). active: ${r.out}, enabled: ${en.out}`
	}
	if (process.platform === 'darwin') {
		if (!existsSync(plistPath())) return 'Not installed.'
		const r = await run(['launchctl', 'print', `gui/${uid()}/${PLIST_LABEL}`])
		return r.code === 0 ? `Installed and loaded (${plistPath()}).` : `Installed (${plistPath()}) but not loaded.`
	}
	if (process.platform === 'win32') {
		if (!existsSync(vbsPath())) return 'Not installed.'
		const lock = readLock(paths().dataDir)
		const running = !!lock && lock.mode === 'daemon' && pidAlive(lock.pid)
		return `Installed (${vbsPath()}). running: ${running ? `yes (pid ${lock!.pid})` : 'no'}`
	}
	return `Autostart is not supported on ${process.platform}`
}
