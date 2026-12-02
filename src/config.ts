import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { mkdirSync } from 'node:fs'

/**
 * Runtime paths and process-level config.
 * Everything lives in ONE data folder so the app is portable:
 *   <dataDir>/wa-mcp.db      SQLite database
 *   <dataDir>/auth/          Baileys session (multi-file auth state)
 *   <dataDir>/media/         downloaded media
 *
 * Resolution order for dataDir: --data-dir flag (set via setDataDir) > WA_MCP_DATA_DIR env > ~/.wa-mcp
 * User-editable settings (country code, timezone, AI provider...) live in the DB `settings` table, see src/settings.ts.
 */
let dataDir = resolve(process.env.WA_MCP_DATA_DIR || join(homedir(), '.wa-mcp'))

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
export const DEFAULT_PORT = Number(process.env.WA_MCP_PORT || 7777)
export const DEFAULT_HOST = process.env.WA_MCP_HOST || '127.0.0.1'
