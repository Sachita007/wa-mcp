import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export interface ServiceSpec {
	/** full argv: executable first */
	argv: string[]
	dataDir: string
}

const UNIT_NAME = 'wa-mcp.service'
const PLIST_LABEL = 'com.wa-mcp'
const TASK_NAME = 'wa-mcp'

// ---------- pure generators ----------
export function systemdQuote(s: string): string {
	return /^[\w@%+=:,./-]+$/.test(s) ? s : `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`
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
Environment=WA_MCP_DATA_DIR=${systemdQuote(spec.dataDir)}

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
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardErrorPath</key><string>${xml(logPath)}</string>
  <key>StandardOutPath</key><string>${xml(logPath)}</string>
</dict>
</plist>
`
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
		const r = await run(['schtasks', ...schtasksCreateArgs(spec)])
		if (r.code !== 0) throw new Error(`schtasks failed: ${r.out}`)
		await run(['schtasks', '/Run', '/TN', TASK_NAME])
		return `Registered scheduled task "${TASK_NAME}" (runs at logon) and started it.`
	}
	throw new Error(`Autostart is not supported on ${process.platform}`)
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
		await run(['schtasks', '/End', '/TN', TASK_NAME])
		const r = await run(['schtasks', '/Delete', '/TN', TASK_NAME, '/F'])
		return r.code === 0 ? 'Scheduled task removed.' : `Nothing to remove (${r.out})`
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
		const r = await run(['schtasks', '/Query', '/TN', TASK_NAME])
		return r.code === 0 ? `Installed:\n${r.out}` : 'Not installed.'
	}
	return `Autostart is not supported on ${process.platform}`
}
