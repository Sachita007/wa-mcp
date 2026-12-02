import { db } from './db/index.ts'

/**
 * User-editable settings, persisted in the `settings` table as JSON.
 * Add new keys here with a default; get/set are fully typed.
 */
export interface Settings {
	/** Country calling code used for numbers typed without one, e.g. "91". null = auto-detect from own number. */
	default_country_code: string | null
	/** IANA timezone for displaying times, e.g. "Asia/Kolkata". null = system timezone. */
	timezone: string | null
	/** Auto-download media types on receipt. */
	media_auto_download: { image: boolean; video: boolean; audio: boolean; document: boolean; sticker: boolean }
	/** Max media size to auto-download (MB). */
	media_max_mb: number
	/** Delete messages older than N days (0 = keep forever). */
	retention_days: number
	/** Store raw WAMessage JSON (needed to download media / reply to old messages). */
	store_raw: boolean
	/** Extra words that count as a mention of me (e.g. my first name). Case-insensitive. */
	mention_keywords: string[]
	/** AI analysis provider. 'codex' = local `codex exec` (uses `codex login` subscription). 'client' = return transcript to MCP client. */
	ai_provider: 'codex' | 'client'
	/** Optional model override for codex (-m). null = codex default. */
	ai_model: string | null
	/** Codex reasoning effort (low|medium|high|xhigh|max|...). null = the model's default. */
	ai_reasoning_effort: string | null
	/** Path to the codex binary. null = find "codex" on PATH. */
	codex_path: string | null
	/** Max outgoing messages per minute (ban protection). */
	send_rate_per_minute: number
	/** Allow fuzzy/partial name matching when SENDING (default false = exact or unique match only). */
	fuzzy_send: boolean
}

export const DEFAULT_SETTINGS: Settings = {
	default_country_code: null,
	timezone: null,
	media_auto_download: { image: false, video: false, audio: false, document: false, sticker: false },
	media_max_mb: 16,
	retention_days: 0,
	store_raw: true,
	mention_keywords: [],
	ai_provider: 'codex',
	ai_model: null,
	ai_reasoning_effort: null,
	codex_path: null,
	send_rate_per_minute: 20,
	fuzzy_send: false
}

export function getSetting<K extends keyof Settings>(key: K): Settings[K] {
	const row = db().query('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | null
	if (!row) return DEFAULT_SETTINGS[key]
	try {
		return JSON.parse(row.value) as Settings[K]
	} catch {
		return DEFAULT_SETTINGS[key]
	}
}

export function setSetting<K extends keyof Settings>(key: K, value: Settings[K]) {
	if (!(key in DEFAULT_SETTINGS)) throw new Error(`Unknown setting: ${String(key)}`)
	db().query('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value))
}

export function getAllSettings(): Settings {
	const out = { ...DEFAULT_SETTINGS } as Record<string, unknown>
	for (const row of db().query('SELECT key, value FROM settings').all() as { key: string; value: string }[]) {
		if (row.key in DEFAULT_SETTINGS) {
			try {
				out[row.key] = JSON.parse(row.value)
			} catch {}
		}
	}
	return out as unknown as Settings
}

/** Internal (non-user) state stored in the same table under "_"-prefixed keys. */
export function getInternal<T>(key: string, fallback: T): T {
	const row = db().query('SELECT value FROM settings WHERE key = ?').get('_' + key) as { value: string } | null
	return row ? (JSON.parse(row.value) as T) : fallback
}
export function setInternal(key: string, value: unknown) {
	db().query('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('_' + key, JSON.stringify(value))
}
