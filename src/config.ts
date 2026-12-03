import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'

/**
 * Runtime paths and process-level config.
 * Everything lives in ONE data folder so the app is portable:
 *   <dataDir>/wa-mcp.db      SQLite database
 *   <dataDir>/auth/          Baileys session (multi-file auth state)
 *   <dataDir>/media/         downloaded media
 *
 * Resolution order (dataDir, port, host): --flag > WA_MCP_* env > install defaults file (written by
 * `wa-mcp service install`, so later CLI calls find a custom --data-dir/--port) > built-in default.
 * User-editable settings (country code, timezone, AI provider...) live in the DB `settings` table, see src/settings.ts.
 */
export interface InstallDefaults {
	data_dir?: string
	port?: number
	host?: string
	/** path of the installed executable */
	bin?: string
}

/** Fixed location (independent of the data dir): %APPDATA%\wa-mcp\defaults.json or $XDG_CONFIG_HOME/wa-mcp/defaults.json */
export function defaultsFilePath(): string {
	if (process.env.WA_MCP_DEFAULTS_FILE) return process.env.WA_MCP_DEFAULTS_FILE
	const base = process.platform === 'win32' ? process.env.APPDATA || join(homedir(), 'AppData', 'Roaming') : process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
	return join(base, 'wa-mcp', 'defaults.json')
}

export function readInstallDefaults(): InstallDefaults {
	try {
		const p = defaultsFilePath()
		if (!existsSync(p)) return {}
		const j = JSON.parse(readFileSync(p, 'utf8')) as InstallDefaults
		return {
			data_dir: typeof j.data_dir === 'string' && j.data_dir ? j.data_dir : undefined,
			port: Number.isInteger(j.port) && j.port! > 0 && j.port! < 65536 ? j.port : undefined,
			host: typeof j.host === 'string' && j.host ? j.host : undefined,
			bin: typeof j.bin === 'string' && j.bin ? j.bin : undefined
		}
	} catch {
		return {}
	}
}

export function writeInstallDefaults(d: InstallDefaults): string {
	const p = defaultsFilePath()
	mkdirSync(join(p, '..'), { recursive: true })
	writeFileSync(p, JSON.stringify(d, null, 2) + '\n')
	return p
}

export function removeInstallDefaults(): void {
	rmSync(defaultsFilePath(), { force: true })
}

const installDefaults = readInstallDefaults()

let dataDir = resolve(process.env.WA_MCP_DATA_DIR || installDefaults.data_dir || join(homedir(), '.wa-mcp'))

export function setDataDir(dir: string) {
	dataDir = resolve(dir)
}

export function paths() {
	const p = {
		dataDir,
		db: join(dataDir, 'wa-mcp.db'),
		auth: join(dataDir, 'auth'),
		media: join(dataDir, 'media'),
		tmp: join(dataDir, 'tmp')
	}
	return p
}

export function ensureDirs() {
	const p = paths()
	for (const d of [p.dataDir, p.auth, p.media, p.tmp]) mkdirSync(d, { recursive: true })
	return p
}

export const APP_NAME = 'wa-mcp'
export const APP_VERSION = '0.1.0'
export const DEFAULT_PORT = Number(process.env.WA_MCP_PORT || installDefaults.port || 7777)
export const DEFAULT_HOST = process.env.WA_MCP_HOST || installDefaults.host || '127.0.0.1'

/**
 * Public base URL when wa-mcp runs behind a reverse proxy (e.g. https://wamcp.example.com).
 * Used for the MCP link shown to users and for the Secure cookie flag. null = local use.
 */
export function publicUrl(env: Record<string, string | undefined> = process.env): string | null {
	const raw = env.WA_MCP_PUBLIC_URL?.trim()
	if (!raw) return null
	let u: URL
	try {
		u = new URL(raw)
	} catch {
		throw new Error(`WA_MCP_PUBLIC_URL is not a valid URL: ${raw}`)
	}
	if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error(`WA_MCP_PUBLIC_URL must be http(s): ${raw}`)
	return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`
}

/** Trust X-Real-IP / X-Forwarded-For from the reverse proxy (only set this behind one). */
export function trustProxy(env: Record<string, string | undefined> = process.env): boolean {
	return env.WA_MCP_TRUST_PROXY === '1'
}
