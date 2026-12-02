// Rules route matching messages (mention/reply/keyword/sender/any) to a webhook as event "rule.matched".
import type { ChatView, MentionRow, MessageRow, PersonView, RuleConfig, RuleRow, RuleTrigger } from '../types.ts'
import { UserError } from '../types.ts'
import { bus } from '../events.ts'
import { db } from '../db/index.ts'
import { childLogger } from '../logger.ts'
import { describeChat, describePerson, toMessageView } from '../resolve/index.ts'
import { enqueueDelivery, getWebhook } from '../webhooks/index.ts'

const log = childLogger('rules')

export interface RuleView {
	id: number
	name: string
	trigger: RuleTrigger
	chats: ChatView[]
	senders: PersonView[]
	keywords: string[]
	options: Pick<RuleConfig, 'include_from_me' | 'groups_only' | 'dms_only'>
	webhook: { id: number; name: string }
	enabled: boolean
	created_at: string
}

const TRIGGERS: RuleTrigger[] = ['mention', 'reply', 'keyword', 'sender', 'any_message']

let cache: { row: RuleRow; config: RuleConfig }[] | null = null
const invalidate = () => {
	cache = null
}

function parseConfig(s: string): RuleConfig {
	try {
		return JSON.parse(s) as RuleConfig
	} catch {
		return {}
	}
}

function enabledRules() {
	if (!cache) {
		cache = (db().query('SELECT * FROM rules WHERE enabled = 1').all() as RuleRow[]).map(row => ({ row, config: parseConfig(row.config) }))
	}
	return cache
}

function validate(trigger: RuleTrigger, config: RuleConfig): RuleConfig {
	if (!TRIGGERS.includes(trigger)) throw new UserError(`Unknown rule trigger "${trigger}". Valid: ${TRIGGERS.join(', ')}`)
	const keywords = (config.keywords ?? []).map(k => k.trim()).filter(Boolean)
	if (trigger === 'keyword' && keywords.length === 0) throw new UserError('A keyword rule needs at least one keyword')
	if (trigger === 'sender' && !(config.senders?.length)) throw new UserError('A sender rule needs at least one sender')
	if (config.groups_only && config.dms_only) throw new UserError('groups_only and dms_only cannot both be set')
	return { ...config, keywords }
}

function lookupRule(idOrName: string | number): RuleRow | null {
	if (typeof idOrName === 'number' || /^\d+$/.test(String(idOrName).trim())) {
		return (db().query('SELECT * FROM rules WHERE id = ?').get(Number(idOrName)) as RuleRow | null) ?? null
	}
	return (db().query('SELECT * FROM rules WHERE name = ? COLLATE NOCASE').get(String(idOrName).trim()) as RuleRow | null) ?? null
}

function view(r: RuleRow): RuleView {
	const c = parseConfig(r.config)
	const w = db().query('SELECT id, name FROM webhooks WHERE id = ?').get(r.webhook_id) as { id: number; name: string } | null
	return {
		id: r.id,
		name: r.name,
		trigger: r.trigger,
		chats: (c.chats ?? []).map(describeChat),
		senders: (c.senders ?? []).map(j => describePerson(j)),
		keywords: c.keywords ?? [],
		options: { include_from_me: !!c.include_from_me, groups_only: !!c.groups_only, dms_only: !!c.dms_only },
		webhook: w ?? { id: r.webhook_id, name: '(deleted)' },
		enabled: !!r.enabled,
		created_at: new Date(r.created_at).toISOString()
	}
}

function requireWebhookId(w: string | number): number {
	const row = getWebhook(w)
	if (!row) throw new UserError(`Webhook "${w}" not found`)
	return row.id
}

/** config chats/senders must already be resolved JIDs. webhook = id or name. */
export function createRule(input: { name: string; trigger: RuleTrigger; config: RuleConfig; webhook: string | number }): RuleView {
	const name = input.name?.trim()
	if (!name) throw new UserError('Rule name is required')
	if (db().query('SELECT id FROM rules WHERE name = ? COLLATE NOCASE').get(name)) throw new UserError(`A rule named "${name}" already exists`)
	const config = validate(input.trigger, input.config ?? {})
	const webhookId = requireWebhookId(input.webhook)
	const info = db()
		.query('INSERT INTO rules (name, trigger, config, webhook_id, enabled, created_at) VALUES (?, ?, ?, ?, 1, ?)')
		.run(name, input.trigger, JSON.stringify(config), webhookId, Date.now())
	invalidate()
	return view(db().query('SELECT * FROM rules WHERE id = ?').get(Number(info.lastInsertRowid)) as RuleRow)
}

export function updateRule(idOrName: string | number, patch: { enabled?: boolean; config?: RuleConfig; webhook?: string | number }): RuleView {
	const r = lookupRule(idOrName)
	if (!r) throw new UserError(`Rule "${idOrName}" not found`)
	const config = patch.config !== undefined ? validate(r.trigger, patch.config) : parseConfig(r.config)
	const webhookId = patch.webhook !== undefined ? requireWebhookId(patch.webhook) : r.webhook_id
	const enabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : r.enabled
	db().query('UPDATE rules SET config = ?, webhook_id = ?, enabled = ? WHERE id = ?').run(JSON.stringify(config), webhookId, enabled, r.id)
	invalidate()
	return view(db().query('SELECT * FROM rules WHERE id = ?').get(r.id) as RuleRow)
}

export function deleteRule(idOrName: string | number): boolean {
	const r = lookupRule(idOrName)
	if (!r) return false
	db().query('DELETE FROM rules WHERE id = ?').run(r.id)
	invalidate()
	return true
}

export function listRules(): RuleView[] {
	return (db().query('SELECT * FROM rules ORDER BY id').all() as RuleRow[]).map(view)
}

// ---------- matching ----------
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Returns the first keyword found in text (case-insensitive, whole-word when keyword edges are alphanumeric). */
export function matchKeyword(text: string | null, keywords: string[]): string | null {
	if (!text) return null
	for (const k of keywords) {
		const pre = /^[\p{L}\p{N}]/u.test(k) ? '(?<![\\p{L}\\p{N}])' : ''
		const post = /[\p{L}\p{N}]$/u.test(k) ? '(?![\\p{L}\\p{N}])' : ''
		if (new RegExp(pre + esc(k) + post, 'iu').test(text)) return k
	}
	return null
}

function digitsOfJid(jid: string): string | null {
	const m = /^(\d+)(?::\d+)?@s\.whatsapp\.net$/.exec(jid)
	return m ? m[1]! : null
}

function chatKind(jid: string): 'group' | 'dm' | 'other' {
	if (jid.endsWith('@g.us')) return 'group'
	if (jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid')) return 'dm'
	return 'other'
}

function passesFilters(config: RuleConfig, m: MessageRow): boolean {
	if (m.from_me && !config.include_from_me) return false
	if (config.chats?.length && !config.chats.includes(m.chat_jid)) return false
	const k = chatKind(m.chat_jid)
	if (config.groups_only && k !== 'group') return false
	if (config.dms_only && k !== 'dm') return false
	return true
}

function senderMatches(config: RuleConfig, m: MessageRow): boolean {
	const senders = config.senders ?? []
	if (m.sender_jid && senders.includes(m.sender_jid)) return true
	if (m.sender_phone) {
		for (const s of senders) if (digitsOfJid(s) === m.sender_phone) return true
	}
	return false
}

const fired = new Map<string, true>()
function firstTime(key: string): boolean {
	if (fired.has(key)) return false
	fired.set(key, true)
	if (fired.size > 5000) fired.delete(fired.keys().next().value!)
	return true
}

function fire(rule: RuleRow, m: MessageRow, matched: { keyword?: string; kind?: string }) {
	if (!firstTime(`${rule.id}:${m.chat_jid}:${m.id}`)) return
	enqueueDelivery(rule.webhook_id, 'rule.matched', {
		rule: { id: rule.id, name: rule.name, trigger: rule.trigger },
		matched,
		message: toMessageView(m),
		chat: describeChat(m.chat_jid),
		from: describePerson(m.sender_jid, m.sender_name)
	})
}

function onMessage(m: MessageRow) {
	for (const { row, config } of enabledRules()) {
		if (row.trigger === 'mention' || row.trigger === 'reply') continue
		if (!passesFilters(config, m)) continue
		if (row.trigger === 'any_message') fire(row, m, {})
		else if (row.trigger === 'sender') {
			if (senderMatches(config, m)) fire(row, m, {})
		} else if (row.trigger === 'keyword') {
			const k = matchKeyword(m.text, config.keywords ?? [])
			if (k) fire(row, m, { keyword: k })
		}
	}
}

function onMention(e: MentionRow) {
	const rules = enabledRules().filter(r => r.row.trigger === e.kind)
	if (rules.length === 0) return
	const m = db().query('SELECT * FROM messages WHERE chat_jid = ? AND id = ?').get(e.chat_jid, e.message_id) as MessageRow | null
	if (!m) return
	for (const { row, config } of rules) {
		if (!passesFilters(config, m)) continue
		if (config.senders?.length && !senderMatches(config, m)) continue
		fire(row, m, { kind: e.kind })
	}
}

let unsubs: (() => void)[] = []

/** Subscribe to the bus and evaluate rules. Idempotent. */
export function startRules(): void {
	if (unsubs.length) return
	invalidate()
	unsubs.push(
		bus.on('message.received', m => {
			try {
				onMessage(m)
			} catch (err) {
				log.error({ err }, 'rule evaluation failed')
			}
		}),
		bus.on('mention', e => {
			try {
				onMention(e)
			} catch (err) {
				log.error({ err }, 'rule evaluation failed')
			}
		})
	)
}

export function stopRules(): void {
	for (const u of unsubs) u()
	unsubs = []
}
