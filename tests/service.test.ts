import { expect, test } from 'bun:test'
import { launchdPlist, systemdQuote, systemdUnit, windowsStartupVbs } from '../src/service/index.ts'

test('systemd unit carries PATH and quotes whole assignments', () => {
	const unit = systemdUnit({ argv: ['/home/u/.local/bin/wa-mcp', 'serve', '--no-open'], dataDir: '/home/u/My Data', path: '/home/u/.local/bin:/usr/bin' })
	expect(unit).toContain('Environment="WA_MCP_DATA_DIR=/home/u/My Data"')
	expect(unit).toContain('Environment=PATH=/home/u/.local/bin:/usr/bin')
	expect(systemdQuote('50%')).toBe('50%%')
})

test('launchd plist sets PATH and data dir env', () => {
	const plist = launchdPlist({ argv: ['/usr/local/bin/wa-mcp', 'serve'], dataDir: '/Users/u/.wa-mcp', path: '/opt/homebrew/bin:/usr/bin' }, '/Users/u/.wa-mcp/wa-mcp.log')
	expect(plist).toContain('<key>PATH</key><string>/opt/homebrew/bin:/usr/bin</string>')
	expect(plist).toContain('<key>WA_MCP_DATA_DIR</key><string>/Users/u/.wa-mcp</string>')
})

test('windows startup vbs runs hidden with correct cmd quoting', () => {
	const vbs = windowsStartupVbs(
		{ argv: ['C:\\Users\\A B\\AppData\\Local\\Programs\\wa-mcp\\wa-mcp.exe', 'serve', '--no-open', '--data-dir', 'C:\\Users\\A B\\.wa-mcp'], dataDir: 'C:\\Users\\A B\\.wa-mcp', path: 'C:\\Windows' },
		'C:\\Users\\A B\\.wa-mcp\\wa-mcp.log'
	)
	const run = vbs.split('\r\n').find(l => l.startsWith('sh.Run '))!
	// VBS literal unescaped => cmd /c ""exe" "serve" ... >> "log" 2>&1"
	const literal = run.slice('sh.Run '.length, run.lastIndexOf(', 0, False'))
	const cmd = literal.slice(1, -1).replace(/""/g, '"')
	expect(cmd).toBe('cmd /c ""C:\\Users\\A B\\AppData\\Local\\Programs\\wa-mcp\\wa-mcp.exe" "serve" "--no-open" "--data-dir" "C:\\Users\\A B\\.wa-mcp" >> "C:\\Users\\A B\\.wa-mcp\\wa-mcp.log" 2>&1"')
	expect(run.endsWith(', 0, False')).toBe(true) // 0 = hidden window, don't wait
	expect(vbs).toContain('sh.Environment("PROCESS")("PATH") = "C:\\Windows"')
})
