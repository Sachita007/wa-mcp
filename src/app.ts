import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { startScheduler, stopScheduler } from './ai/index.ts'
import { ensureDirs, paths } from './config.ts'
import { closeDb, db, nowSec, openDb } from './db/index.ts'
import { childLogger } from './logger.ts'
import { closeMcpSessions } from './mcp/server.ts'
import { startRules, stopRules } from './rules/index.ts'
import { getSetting } from './settings.ts'
import { startWebhooks, stopWebhooks } from './webhooks/index.ts'
import { wa } from './wa/client.ts'

const log = childLogger('app')

export interface AppStartOptions {
	/** start the WhatsApp socket (default true) */
	whatsapp?: boolean
	/** start webhooks worker, rules engine, scheduler (default true) */
	background?: boolean
}

type Mode = 'daemon' | 'stdio' | 'cli'
let mode: Mode = 'cli'
let httpUrl: string | null = null
let startedAt: number | null = null
let started = false
let startPromise: Promise<void> | null = null
let backgroundStarted = false
let retentionTimer: ReturnType<typeof setInterval> | null = null

/** True if a WhatsApp session has been linked (creds.json says registered). */
export function isLinked(): boolean {
	try {
		const f = join(paths().auth, 'creds.json')
		if (!existsSync(f)) return false
		return JSON.parse(readFileSync(f, 'utf8'))?.registered === true
	} catch {
		return false
	}
}

/** Delete messages older than the retention window. Returns number deleted. */
export function pruneOldMessages(): number {
	const days = getSetting('retention_days')
	if (!days || days <= 0) return 0
	const cutoff = nowSec() - days * 86400
	const r = db().query('DELETE FROM messages WHERE timestamp < ?').run(cutoff)
	if (r.changes) log.info({ deleted: r.changes, days }, 'retention pruning')
	return r.changes
}

/** Open DB, start WhatsApp + background services. Idempotent. */
export async function startApp(opts: AppStartOptions = {}): Promise<void> {
	if (startPromise) return startPromise
	startPromise = (async () => {
		ensureDirs()
		openDb()
		const wantWa = opts.whatsapp !== false
		if (opts.background !== false && !backgroundStarted) {
			backgroundStarted = true
			startWebhooks()
			startRules()
			startScheduler()
			const prune = () => {
				try {
					pruneOldMessages()
				} catch (err) {
					log.warn({ err }, 'retention pruning failed')
				}
			}
			setTimeout(prune, 15_000).unref?.()
			retentionTimer = setInterval(prune, 3600_000)
			retentionTimer.unref?.()
		}
		if (wantWa && (mode === 'daemon' || isLinked())) {
			await wa.start().catch(err => log.error({ err }, 'WhatsApp start failed'))
		}
		started = true
		startedAt = Date.now()
	})()
	try {
		await startPromise
	} catch (err) {
		startPromise = null
		throw err
	}
}

/** Graceful shutdown of everything started by startApp. */
export async function stopApp(): Promise<void> {
	if (!startPromise) return
	try {
		await startPromise
	} catch {}
	if (retentionTimer) clearInterval(retentionTimer)
	retentionTimer = null
	if (backgroundStarted) {
		stopScheduler()
		stopRules()
		stopWebhooks()
		backgroundStarted = false
	}
	await wa.stop().catch(err => log.warn({ err }, 'wa.stop failed'))
	await closeMcpSessions().catch(err => log.warn({ err }, 'closeMcpSessions failed'))
	closeDb()
	started = false
	startPromise = null
	startedAt = null
}

export function appStarted(): boolean {
	return started
}

/** Info about how this process runs (for wa_status / setup page). */
export function appState(): { mode: Mode; started_at: number | null; http_url: string | null; data_dir: string } {
	return { mode, started_at: startedAt, http_url: httpUrl, data_dir: paths().dataDir }
}
export function setAppMode(m: Mode, url?: string | null): void {
	mode = m
	if (url !== undefined) httpUrl = url
}
