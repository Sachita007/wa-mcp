// CONTRACT STUB — implemented by the CLI/web agent. Keep exported names/signatures stable.
// MCP tools may import `ensureConnected` / `appState`.

export interface AppStartOptions {
	/** start the WhatsApp socket (default true) */
	whatsapp?: boolean
	/** start webhooks worker, rules engine, scheduler (default true) */
	background?: boolean
}

/** Open DB, start WhatsApp + background services. Idempotent. */
export async function startApp(_opts: AppStartOptions = {}): Promise<void> {
	throw new Error('not implemented')
}

/** Graceful shutdown of everything started by startApp. */
export async function stopApp(): Promise<void> {
	throw new Error('not implemented')
}

/** Info about how this process runs (for wa_status / setup page). */
export function appState(): { mode: 'daemon' | 'stdio' | 'cli'; started_at: number | null; http_url: string | null; data_dir: string } {
	throw new Error('not implemented')
}
export function setAppMode(_mode: 'daemon' | 'stdio' | 'cli', _httpUrl?: string | null): void {
	throw new Error('not implemented')
}
