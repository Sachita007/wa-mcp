// Webhooks: CRUD, signed delivery with retries, and bus -> webhook forwarding.
//
// Delivery request (POST, JSON body):
//   { "event": string, "delivery_id": number, "timestamp": ISO string, "data": ... }
// Headers: Content-Type, User-Agent: wa-mcp/<version>, X-WA-MCP-Event, X-WA-MCP-Delivery,
//   X-WA-MCP-Timestamp (unix seconds), X-WA-MCP-Signature: "sha256=<hex>".
//
// SIGNATURE SCHEME (for receivers): signature = hex(HMAC_SHA256(secret, `${X-WA-MCP-Timestamp}.${rawBody}`)),
// where rawBody is the exact request body bytes as a string. Compare in constant time and reject
// timestamps that are too old (e.g. > 5 minutes) to prevent replays.
import { createHmac, randomBytes } from 'node:crypto'
import type { WebhookDeliveryRow, WebhookRow } from '../types.ts'
import { UserError } from '../types.ts'
import { bus, WEBHOOK_EVENT_NAMES, type WebhookEventName } from '../events.ts'
import { db } from '../db/index.ts'
import { APP_VERSION } from '../config.ts'
import { childLogger } from '../logger.ts'
import { describeChat, describePerson, toMessageView } from '../resolve/index.ts'
import type { MessageRow } from '../types.ts'

const log = childLogger('webhooks')

export interface WebhookView {
	id: number
	name: string
	url: string
	events: string[]
	enabled: boolean
	secret_preview: string // first 6 chars + "…"
	created_at: string
}

const CONCURRENCY = 4
const PRUNE_AGE_MS = 7 * 24 * 3600_000
const PRUNE_EVERY_MS = 3 * 3600_000
let BACKOFF_MS = [10_000, 30_000, 120_000, 600_000, 1_800_000, 3_600_000]
let MAX_ATTEMPTS = 7

/** Test hook: shorten retry delays (ms) and optionally the max attempts. */
export function __setBackoffForTests(delaysMs: number[], maxAttempts = delaysMs.length + 1) {
	BACKOFF_MS = delaysMs
	MAX_ATTEMPTS = maxAttempts
}

// ---------- helpers ----------
let cache: WebhookRow[] | null = null
const invalidate = () => {
	cache = null
}
function enabledWebhooks(): WebhookRow[] {
	if (!cache) cache = db().query('SELECT * FROM webhooks WHERE enabled = 1').all() as WebhookRow[]
	return cache
}

function parseEvents(s: string): string[] {
	try {
		const v = JSON.parse(s)
		return Array.isArray(v) ? v.map(String) : ['*']
	} catch {
		return ['*']
	}
}

function view(r: WebhookRow): WebhookView {
	return {
		id: r.id,
		name: r.name,
		url: r.url,
		events: parseEvents(r.events),
		enabled: !!r.enabled,
		secret_preview: r.secret.slice(0, 6) + '…',
		created_at: new Date(r.created_at).toISOString()
	}
}

function validateUrl(url: string): string {
	let u: URL
	try {
		u = new URL(url)
	} catch {
		throw new UserError(`Invalid webhook URL: ${url}`)
	}
	if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new UserError('Webhook URL must start with http:// or https://')
	return u.toString()
}

function validateEvents(events: string[] | undefined): string[] {
	if (!events || events.length === 0) return ['*']
	for (const e of events) {
		if (e !== '*' && !(WEBHOOK_EVENT_NAMES as readonly string[]).includes(e)) {
			throw new UserError(`Unknown webhook event "${e}". Valid: ${WEBHOOK_EVENT_NAMES.join(', ')} or "*"`)
		}
	}
	return events.includes('*') ? ['*'] : [...new Set(events)]
}

function lookup(idOrName: string | number): WebhookRow | null {
	if (typeof idOrName === 'number' || /^\d+$/.test(String(idOrName).trim())) {
		return (db().query('SELECT * FROM webhooks WHERE id = ?').get(Number(idOrName)) as WebhookRow | null) ?? null
	}
	return (db().query('SELECT * FROM webhooks WHERE name = ? COLLATE NOCASE').get(String(idOrName).trim()) as WebhookRow | null) ?? null
}

function requireWebhook(idOrName: string | number): WebhookRow {
	const w = lookup(idOrName)
	if (!w) throw new UserError(`Webhook "${idOrName}" not found`)
	return w
}

// ---------- CRUD ----------
export function createWebhook(input: { name: string; url: string; events?: string[]; secret?: string }): WebhookView & { secret: string } {
	const name = input.name?.trim()
	if (!name) throw new UserError('Webhook name is required')
	if (lookup(name) && !/^\d+$/.test(name)) throw new UserError(`A webhook named "${name}" already exists`)
	const url = validateUrl(input.url)
	const events = validateEvents(input.events)
	const secret = input.secret || randomBytes(32).toString('hex')
	const info = db()
		.query('INSERT INTO webhooks (name, url, secret, events, enabled, created_at) VALUES (?, ?, ?, ?, 1, ?)')
		.run(name, url, secret, JSON.stringify(events), Date.now())
	invalidate()
	const row = db().query('SELECT * FROM webhooks WHERE id = ?').get(Number(info.lastInsertRowid)) as WebhookRow
	return { ...view(row), secret }
}

/** idOrName: numeric id or name (case-insensitive) */
export function getWebhook(idOrName: string | number): WebhookRow | null {
	return lookup(idOrName)
}

export function updateWebhook(
	idOrName: string | number,
	patch: { name?: string; url?: string; events?: string[]; enabled?: boolean; rotate_secret?: boolean }
): WebhookView & { secret?: string } {
	const w = requireWebhook(idOrName)
	const name = patch.name !== undefined ? patch.name.trim() : w.name
	if (!name) throw new UserError('Webhook name cannot be empty')
	if (name.toLowerCase() !== w.name.toLowerCase()) {
		const other = db().query('SELECT id FROM webhooks WHERE name = ? COLLATE NOCASE').get(name)
		if (other) throw new UserError(`A webhook named "${name}" already exists`)
	}
	const url = patch.url !== undefined ? validateUrl(patch.url) : w.url
	const events = patch.events !== undefined ? validateEvents(patch.events) : parseEvents(w.events)
	const enabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : w.enabled
	const secret = patch.rotate_secret ? randomBytes(32).toString('hex') : w.secret
	db().query('UPDATE webhooks SET name = ?, url = ?, events = ?, enabled = ?, secret = ? WHERE id = ?').run(name, url, JSON.stringify(events), enabled, secret, w.id)
	invalidate()
	const row = db().query('SELECT * FROM webhooks WHERE id = ?').get(w.id) as WebhookRow
	return patch.rotate_secret ? { ...view(row), secret } : view(row)
}

export function deleteWebhook(idOrName: string | number): boolean {
	const w = lookup(idOrName)
	if (!w) return false
	db().query('DELETE FROM webhooks WHERE id = ?').run(w.id)
	invalidate()
	return true
}

export function listWebhooks(): WebhookView[] {
	return (db().query('SELECT * FROM webhooks ORDER BY id').all() as WebhookRow[]).map(view)
}

// ---------- delivery ----------
function sign(secret: string, timestamp: string, body: string): string {
	return 'sha256=' + createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')
}

interface SendResult {
	ok: boolean
	status: number | null
	error: string | null
	duration_ms: number
}

async function send(w: WebhookRow, deliveryId: number, event: string, data: unknown): Promise<SendResult> {
	const nowIso = new Date().toISOString()
	const body = JSON.stringify({ event, delivery_id: deliveryId, timestamp: nowIso, data })
	const ts = String(Math.floor(Date.now() / 1000))
	const t0 = performance.now()
	try {
		const res = await fetch(w.url, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'User-Agent': `wa-mcp/${APP_VERSION}`,
				'X-WA-MCP-Event': event,
				'X-WA-MCP-Delivery': String(deliveryId),
				'X-WA-MCP-Timestamp': ts,
				'X-WA-MCP-Signature': sign(w.secret, ts, body)
			},
			body,
			redirect: 'manual',
			signal: AbortSignal.timeout(10_000)
		})
		// drain body so the connection can be reused
		await res.arrayBuffer().catch(() => {})
		const ok = res.status >= 200 && res.status < 300
		return { ok, status: res.status, error: ok ? null : `HTTP ${res.status}`, duration_ms: Math.round(performance.now() - t0) }
	} catch (err) {
		return { ok: false, status: null, error: err instanceof Error ? err.message : String(err), duration_ms: Math.round(performance.now() - t0) }
	}
}

/** Queue a delivery to one webhook (ignores its event filter). Returns delivery id. */
export function enqueueDelivery(webhookId: number, event: WebhookEventName | string, data: unknown): number {
	const now = Date.now()
	const info = db()
		.query("INSERT INTO webhook_deliveries (webhook_id, event, payload, status, attempts, next_attempt_at, created_at) VALUES (?, ?, ?, 'pending', 0, ?, ?)")
		.run(webhookId, event, JSON.stringify(data ?? null), now, now)
	kick()
	return Number(info.lastInsertRowid)
}

/** Queue delivery to every enabled webhook subscribed to event (or "*"). */
export function dispatchEvent(event: WebhookEventName, data: unknown): number[] {
	const ids: number[] = []
	for (const w of enabledWebhooks()) {
		const evs = parseEvents(w.events)
		if (evs.includes('*') || evs.includes(event)) ids.push(enqueueDelivery(w.id, event, data))
	}
	return ids
}

/** Send a sample event immediately and return the result. */
export async function testWebhook(idOrName: string | number): Promise<SendResult> {
	const w = requireWebhook(idOrName)
	const data = { message: 'Hello from wa-mcp' }
	const now = Date.now()
	const info = db()
		.query("INSERT INTO webhook_deliveries (webhook_id, event, payload, status, attempts, created_at) VALUES (?, 'test', ?, 'pending', 0, ?)")
		.run(w.id, JSON.stringify(data), now)
	const id = Number(info.lastInsertRowid)
	const r = await send(w, id, 'test', data)
	db()
		.query('UPDATE webhook_deliveries SET status = ?, attempts = 1, last_status_code = ?, last_error = ?, delivered_at = ? WHERE id = ?')
		.run(r.ok ? 'success' : 'failed', r.status, r.error, r.ok ? Date.now() : null, id)
	return r
}

export function listDeliveries(opts: { webhook?: string | number; status?: 'pending' | 'success' | 'failed'; limit?: number }): WebhookDeliveryRow[] {
	const where: string[] = []
	const params: (string | number)[] = []
	if (opts.webhook !== undefined) {
		where.push('webhook_id = ?')
		params.push(requireWebhook(opts.webhook).id)
	}
	if (opts.status) {
		where.push('status = ?')
		params.push(opts.status)
	}
	const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500)
	return db()
		.query(`SELECT * FROM webhook_deliveries ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ${limit}`)
		.all(...params) as WebhookDeliveryRow[]
}

/** Re-queue a delivery (attempts are kept). */
export function retryDelivery(deliveryId: number): void {
	const r = db().query("UPDATE webhook_deliveries SET status = 'pending', next_attempt_at = ?, last_error = NULL WHERE id = ?").run(Date.now(), deliveryId)
	if (r.changes === 0) throw new UserError(`Delivery ${deliveryId} not found`)
	kick()
}

// ---------- worker ----------
let timer: ReturnType<typeof setTimeout> | null = null
let started = false
const inflight = new Set<number>()
let pruneTimer: ReturnType<typeof setInterval> | null = null
let unsubs: (() => void)[] = []

function kick() {
	if (!started) return
	schedule(0)
}

function schedule(delay: number) {
	if (!started) return
	if (timer) clearTimeout(timer)
	timer = setTimeout(tick, Math.max(0, delay))
	;(timer as { unref?: () => void }).unref?.()
}

function tick() {
	timer = null
	if (!started) return
	try {
		const slots = CONCURRENCY - inflight.size
		if (slots > 0) {
			const due = db()
				.query("SELECT * FROM webhook_deliveries WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY next_attempt_at LIMIT ?")
				.all(Date.now(), slots + inflight.size + 1) as WebhookDeliveryRow[]
			let launched = 0
			for (const d of due) {
				if (launched >= slots) break
				if (inflight.has(d.id)) continue
				inflight.add(d.id)
				launched++
				void processDelivery(d)
			}
		}
		if (inflight.size >= CONCURRENCY) return // a completion will reschedule
		const next = db().query("SELECT MIN(next_attempt_at) AS t FROM webhook_deliveries WHERE status = 'pending'").get() as { t: number | null }
		const delay = next.t === null ? 60_000 : Math.min(Math.max(next.t - Date.now(), 0), 60_000)
		// if the earliest is in-flight itself, avoid a hot loop
		schedule(inflight.size > 0 && delay === 0 ? 50 : delay)
	} catch (err) {
		log.error({ err }, 'worker tick failed')
		schedule(5_000)
	}
}

async function processDelivery(d: WebhookDeliveryRow) {
	try {
		const w = db().query('SELECT * FROM webhooks WHERE id = ?').get(d.webhook_id) as WebhookRow | null
		if (!w || !w.enabled) {
			db().query("UPDATE webhook_deliveries SET status = 'failed', last_error = 'webhook disabled', next_attempt_at = NULL WHERE id = ?").run(d.id)
			return
		}
		let data: unknown = null
		try {
			data = JSON.parse(d.payload)
		} catch {}
		const r = await send(w, d.id, d.event, data)
		const attempts = d.attempts + 1
		if (r.ok) {
			db()
				.query("UPDATE webhook_deliveries SET status = 'success', attempts = ?, last_status_code = ?, last_error = NULL, next_attempt_at = NULL, delivered_at = ? WHERE id = ?")
				.run(attempts, r.status, Date.now(), d.id)
		} else if (attempts >= MAX_ATTEMPTS) {
			db()
				.query("UPDATE webhook_deliveries SET status = 'failed', attempts = ?, last_status_code = ?, last_error = ?, next_attempt_at = NULL WHERE id = ?")
				.run(attempts, r.status, r.error, d.id)
			log.warn({ delivery: d.id, webhook: w.name, error: r.error }, 'webhook delivery failed permanently')
		} else {
			const delay = BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)] ?? 60_000
			db()
				.query("UPDATE webhook_deliveries SET attempts = ?, last_status_code = ?, last_error = ?, next_attempt_at = ? WHERE id = ?")
				.run(attempts, r.status, r.error, Date.now() + delay, d.id)
		}
	} catch (err) {
		log.error({ err, delivery: d.id }, 'processing delivery failed')
	} finally {
		inflight.delete(d.id)
		schedule(0)
	}
}

function prune() {
	try {
		db().query("DELETE FROM webhook_deliveries WHERE status = 'success' AND created_at < ?").run(Date.now() - PRUNE_AGE_MS)
	} catch (err) {
		log.error({ err }, 'prune failed')
	}
}

// ---------- bus forwarding ----------
function forward() {
	const on = bus.on.bind(bus)
	const has = () => enabledWebhooks().length > 0
	unsubs.push(
		on('message.received', row => {
			if (!has() || row.chat_jid === 'status@broadcast') return
			dispatchEvent('message.received', toMessageView(row))
		}),
		on('message.updated', row => {
			if (!has() || row.chat_jid === 'status@broadcast') return
			dispatchEvent('message.updated', toMessageView(row))
		}),
		on('message.deleted', e => {
			if (!has()) return
			dispatchEvent('message.deleted', { chat: describeChat(e.chat_jid), id: e.id })
		}),
		on('reaction', e => {
			if (!has()) return
			dispatchEvent('reaction', { chat: describeChat(e.chat_jid), message_id: e.message_id, emoji: e.emoji, by: describePerson(e.reactor_jid), removed: e.removed })
		}),
		on('mention', m => {
			if (!has()) return
			const row = db().query('SELECT * FROM messages WHERE chat_jid = ? AND id = ?').get(m.chat_jid, m.message_id) as MessageRow | null
			if (!row) return
			dispatchEvent('mention', { kind: m.kind, chat: describeChat(m.chat_jid), message: toMessageView(row), from: describePerson(m.sender_jid, row.sender_name) })
		}),
		on('group.participants', e => {
			if (!has()) return
			dispatchEvent('group.participants', {
				group: describeChat(e.group_jid),
				action: e.action,
				participants: e.participants.map(p => describePerson(p)),
				by: e.by ? describePerson(e.by) : null
			})
		}),
		on('group.updated', e => {
			if (!has()) return
			dispatchEvent('group.updated', { group: describeChat(e.group_jid), changes: e.changes })
		})
	)
	let lastState: string | null = null
	unsubs.push(
		on('connection.update', s => {
			if (s.state === lastState) return
			lastState = s.state
			if (!has()) return
			const { qr, ...rest } = s
			dispatchEvent('connection.update', { ...rest, has_qr: !!qr })
		})
	)
}

/** Start background delivery worker + bus->webhook forwarding. Idempotent. */
export function startWebhooks(): void {
	if (started) return
	started = true
	invalidate()
	prune()
	pruneTimer = setInterval(prune, PRUNE_EVERY_MS)
	;(pruneTimer as { unref?: () => void }).unref?.()
	forward()
	schedule(0)
}

export function stopWebhooks(): void {
	started = false
	if (timer) clearTimeout(timer)
	timer = null
	if (pruneTimer) clearInterval(pruneTimer)
	pruneTimer = null
	for (const u of unsubs) u()
	unsubs = []
}
