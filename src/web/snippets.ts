import type { SelfCommand } from '../cli/runtime.ts'

export interface SnippetInput {
	url: string // e.g. http://127.0.0.1:7777/mcp
	self: SelfCommand
	token?: string | null
	dataDir?: string | null // only included in stdio commands when non-default
}

export interface Snippets {
	claude_code_http: string
	claude_code_stdio: string
	claude_desktop: string
	codex_toml: string
	codex_http_toml: string
	cursor: string
}

const shq = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`)

export function stdioArgs(self: SelfCommand, dataDir?: string | null): string[] {
	return [...self.args, 'stdio', ...(dataDir ? ['--data-dir', dataDir] : [])]
}

export function buildSnippets(i: SnippetInput): Snippets {
	const args = stdioArgs(i.self, i.dataDir)
	const header = i.token ? { Authorization: `Bearer ${i.token}` } : null
	const stdioEntry = { command: i.self.command, args }
	const claude_code_http = `claude mcp add --transport http --scope user wa-mcp ${i.url}${i.token ? ` --header "Authorization: Bearer ${i.token}"` : ''}`
	const claude_code_stdio = `claude mcp add --scope user wa-mcp -- ${[i.self.command, ...args].map(shq).join(' ')}`
	const claude_desktop = JSON.stringify({ mcpServers: { 'wa-mcp': stdioEntry } }, null, 2)
	const codex_toml = `[mcp_servers.wa-mcp]\ncommand = ${JSON.stringify(i.self.command)}\nargs = ${JSON.stringify(args)}\n`
	const codex_http_toml = `[mcp_servers.wa-mcp]\nurl = ${JSON.stringify(i.url)}\n` + (header ? `http_headers = { Authorization = ${JSON.stringify(header.Authorization)} }\n` : '')
	const cursor = JSON.stringify({ mcpServers: { 'wa-mcp': { url: i.url, ...(header ? { headers: header } : {}) } } }, null, 2)
	return { claude_code_http, claude_code_stdio, claude_desktop, codex_toml, codex_http_toml, cursor }
}

export const CLIENT_ALIASES: Record<string, (keyof Snippets)[]> = {
	'claude-code': ['claude_code_http', 'claude_code_stdio'],
	claude: ['claude_code_http', 'claude_code_stdio'],
	'claude-desktop': ['claude_desktop'],
	desktop: ['claude_desktop'],
	codex: ['codex_toml', 'codex_http_toml'],
	cursor: ['cursor']
}

const TITLES: Record<keyof Snippets, string> = {
	claude_code_http: 'Claude Code (HTTP, needs `wa-mcp serve` running)',
	claude_code_stdio: 'Claude Code (stdio, starts on demand)',
	claude_desktop: 'Claude Desktop: claude_desktop_config.json',
	codex_toml: 'Codex: ~/.codex/config.toml (stdio)',
	codex_http_toml: 'Codex: ~/.codex/config.toml (HTTP)',
	cursor: 'Cursor: ~/.cursor/mcp.json'
}

export function formatSnippets(s: Snippets, client?: string | null): string {
	const keys = client ? CLIENT_ALIASES[client.toLowerCase()] : (Object.keys(TITLES) as (keyof Snippets)[])
	if (!keys) throw new Error(`Unknown client "${client}". Use one of: claude-code, claude-desktop, codex, cursor`)
	return keys.map(k => `# ${TITLES[k]}\n${s[k].trimEnd()}\n`).join('\n')
}
