// Converts between what humans type (numbers, names, group names, aliases) and JIDs, and renders readable views.
import { db } from '../db/index.ts'
import { getInternal, getSetting } from '../settings.ts'
import {
	type ChatRow,
	type ChatType,
	type ChatView,
	type ContactRow,
	type EntityKind,
	type MessageRow,
	type MessageView,
	type PersonView,
	type ReactionRow,
	type ResolvedEntity,
	type ResolveResult,
	UserError
} from '../types.ts'
import { formatTime, parseTimeInput } from './time.ts'

export { formatTime, parseTimeInput }

export interface ResolveOptions {
	/** restrict to these kinds (default: all) */
	kinds?: EntityKind[]
	/** strict mode for sending: no partial/fuzzy name matches unless settings.fuzzy_send */
	forSend?: boolean
	/** max candidates returned when ambiguous (default 10) */
	limit?: number
}

// ---------------------------------------------------------------- phone numbers

/** ITU country calling codes (prefix-free, so longest/shortest prefix match is equivalent). */
const CC_LIST: string[] = (() => {
	const out = new Set<string>(['1', '7'])
	const add = (...xs: (string | number)[]) => xs.forEach((x) => out.add(String(x)))
	add(20, 27, 30, 31, 32, 33, 34, 36, 39, 40, 41, 43, 44, 45, 46, 47, 48, 49)
	add(51, 52, 53, 54, 55, 56, 57, 58, 60, 61, 62, 63, 64, 65, 66, 81, 82, 84, 86, 90, 91, 92, 93, 94, 95, 98)
	add(211, 212, 213, 216, 218, 290, 291, 297, 298, 299, 420, 421, 423, 850, 852, 853, 855, 856, 880, 886)
	add(960, 961, 962, 963, 964, 965, 966, 967, 968, 970, 971, 972, 973, 974, 975, 976, 977)
	add(992, 993, 994, 995, 996, 998)
	for (let i = 220; i <= 258; i++) add(i)
	for (let i = 260; i <= 269; i++) add(i)
	for (let i = 350; i <= 359; i++) add(i)
	for (let i = 370; i <= 389; i++) add(i)
	for (let i = 500; i <= 509; i++) add(i)
	for (let i = 590; i <= 599; i++) add(i)
	for (let i = 670; i <= 692; i++) add(i)
	return [...out]
})()
const CC_SET = new Set(CC_LIST)

/** Country calling code at the start of an international number, or null. */
function ccOfNumber(digits: string): string | null {
	for (const n of [1, 2, 3]) {
		const p = digits.slice(0, n)
		if (p.length === n && CC_SET.has(p)) return p
	}
	return null
}

export function normalizePhone(input: string, defaultCc?: string | null): string | null {
	if (typeof input !== 'string') return null
	let s = input.trim()
	if (!s || /[a-z]/i.test(s)) return null
	s = s.replace(/[\s\-.()]/g, '')
	if (!/^\+?\d+$/.test(s)) return null
	const cc = defaultCc ? defaultCc.replace(/\D/g, '') || null : null
	let digits: string
	if (s.startsWith('+')) digits = s.slice(1)
	else if (s.startsWith('00')) digits = s.slice(2)
	else if (s.startsWith('0')) {
		if (!cc) return null
		digits = cc + s.slice(1).replace(/^0+/, '')
	} else if (cc) {
		const hasCc = s.startsWith(cc) && s.length >= cc.length + 7
		digits = hasCc || s.length > 11 ? s : cc + s
	} else digits = s
	if (digits.length < 8 || digits.length > 15 || digits.replace(/\D/g, '').length < 7) return null
	return digits
}

function stripDevice(jid: string): string {
	return jid.replace(/:\d+@/, '@')
}
const isPnJid = (j: string) => j.endsWith('@s.whatsapp.net')
const isLidJid = (j: string) => j.endsWith('@lid')
const isGroupJid = (j: string) => j.endsWith('@g.us')
const userPart = (j: string) => j.split('@')[0]!.split(':')[0]!

interface Me {
	jid: string
	lid: string | null
	phone: string | null
	name: string | null
}
function getMe(): Me | null {
	try {
		return getInternal<Me | null>('me', null)
	} catch {
		return null
	}
}

export function defaultCountryCode(): string | null {
	const set = getSetting('default_country_code')
	if (set && String(set).replace(/\D/g, '')) return String(set).replace(/\D/g, '')
	const me = getMe()
	const phone = me?.phone?.replace(/\D/g, '') || (me?.jid && isPnJid(me.jid) ? userPart(me.jid) : null)
	return phone ? ccOfNumber(phone) : null
}

export function phoneFromJid(jid: string): string | null {
	if (!jid) return null
	const j = stripDevice(jid)
	if (isPnJid(j)) return userPart(j)
	if (isLidJid(j)) {
		const m = db().query('SELECT pn_jid FROM lid_map WHERE lid = ?').get(j) as { pn_jid: string } | null
		if (m) return userPart(m.pn_jid)
		const c = db().query('SELECT phone FROM contacts WHERE (lid = ? OR jid = ?) AND phone IS NOT NULL LIMIT 1').get(j, j) as { phone: string } | null
		return c?.phone ?? null
	}
	return null
}

export function jidFromPhone(phone: string): string {
	return `${phone.replace(/\D/g, '')}@s.whatsapp.net`
}

// ---------------------------------------------------------------- contact lookup helpers

/** All contact rows that refer to the same person as jid (PN rows first). */
function contactRowsFor(jid: string): ContactRow[] {
	const base = stripDevice(jid)
	const keys = new Set<string>([base])
	if (isLidJid(base)) {
		const m = db().query('SELECT pn_jid FROM lid_map WHERE lid = ?').get(base) as { pn_jid: string } | null
		if (m) keys.add(m.pn_jid)
	} else if (isPnJid(base)) {
		for (const r of db().query('SELECT lid FROM lid_map WHERE pn_jid = ?').all(base) as { lid: string }[]) keys.add(r.lid)
	}
	const phones = new Set<string>()
	for (const k of keys) if (isPnJid(k)) phones.add(userPart(k))
	const rows = new Map<string, ContactRow>()
	const q = db().query('SELECT * FROM contacts WHERE jid = ? OR lid = ?')
	for (const k of keys) for (const r of q.all(k, k) as ContactRow[]) rows.set(r.jid, r)
	const qp = db().query('SELECT * FROM contacts WHERE phone = ?')
	for (const p of phones) for (const r of qp.all(p) as ContactRow[]) rows.set(r.jid, r)
	return [...rows.values()].sort((a, b) => Number(isPnJid(b.jid)) - Number(isPnJid(a.jid)))
}

function chatRow(jid: string): ChatRow | null {
	return db().query('SELECT * FROM chats WHERE jid = ?').get(jid) as ChatRow | null
}

function isMeJid(jid: string, me: Me | null): boolean {
	if (!me) return false
	const j = stripDevice(jid)
	if (me.jid && stripDevice(me.jid) === j) return true
	if (me.lid && stripDevice(me.lid) === j) return true
	return false
}

// ---------------------------------------------------------------- views

export function describePerson(jid: string | null | undefined, fallbackName?: string | null): PersonView {
	if (!jid) {
		const fb = fallbackName?.trim()
		return { name: fb || 'Unknown (hidden number)', number: null, hidden: true, id: '' }
	}
	const id = stripDevice(jid)
	const me = getMe()
	const phone = phoneFromJid(id) ?? contactRowsFor(id).find((r) => r.phone)?.phone ?? null
	const number = phone ? `+${phone}` : null
	if (isMeJid(id, me)) {
		const mePhone = phone ?? me?.phone ?? null
		return { name: 'You', number: mePhone ? `+${mePhone.replace(/\D/g, '')}` : null, is_me: true, id }
	}
	const rows = contactRowsFor(id)
	const pick = (f: 'local_name' | 'saved_name' | 'verified_name' | 'push_name') => rows.find((r) => r[f]?.trim())?.[f]?.trim() ?? null
	const name = pick('local_name') ?? pick('saved_name') ?? pick('verified_name') ?? pick('push_name') ?? fallbackName?.trim() ?? number ?? 'Unknown (hidden number)'
	const view: PersonView = { name, number, id }
	if (!number) view.hidden = true
	return view
}

export function describeChat(jid: string): ChatView {
	const id = stripDevice(jid)
	const chat = chatRow(jid) ?? chatRow(id)
	if (isGroupJid(id)) {
		const g = db().query('SELECT subject FROM groups WHERE jid = ?').get(id) as { subject: string | null } | null
		return { name: g?.subject?.trim() || chat?.name?.trim() || 'Unknown group', type: 'group', id }
	}
	if (id === 'status@broadcast') return { name: chat?.name || 'Status updates', type: 'status', id }
	if (id.endsWith('@broadcast')) return { name: chat?.name || 'Broadcast list', type: 'broadcast', id }
	if (id.endsWith('@newsletter')) return { name: chat?.name || 'Channel', type: 'newsletter', id }
	const p = describePerson(id, chat?.name)
	return { name: p.name, type: 'dm', number: p.number, id }
}

const MEDIA_TYPES = new Set(['image', 'video', 'audio', 'voice', 'document', 'sticker'])

function mentionJids(row: { mentions: string }): string[] {
	try {
		const v = JSON.parse(row.mentions || '[]')
		return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []
	} catch {
		return []
	}
}

export function toMessageView(row: MessageRow, opts?: { reactions?: boolean }): MessageView {
	const me = getMe()
	const senderJid = row.from_me ? (me?.jid ?? row.sender_jid) : (row.sender_jid ?? (isGroupJid(row.chat_jid) ? null : row.chat_jid))
	const mj = mentionJids(row)
	const deleted = !!row.deleted
	const view: MessageView = {
		id: row.id,
		chat: describeChat(row.chat_jid),
		sender: describePerson(senderJid, row.sender_name),
		from_me: !!row.from_me,
		time: formatTime(row.timestamp),
		timestamp: row.timestamp,
		type: row.type,
		text: deleted ? null : rewriteMentions(row.text, mj)
	}
	if (row.from_me) view.sender = { ...view.sender, is_me: true, name: 'You' }
	if (mj.length) view.mentions = mj.map((j) => describePerson(j))
	if (row.quoted_id) {
		view.quoted = {
			id: row.quoted_id,
			sender: row.quoted_sender_jid ? describePerson(row.quoted_sender_jid) : undefined,
			text: row.quoted_text
		}
	}
	if (row.media_mimetype || MEDIA_TYPES.has(row.type)) {
		view.media = { mimetype: row.media_mimetype, size: row.media_size, filename: row.media_filename, downloaded: !!row.media_path }
	}
	if (opts?.reactions) {
		const rs = db().query('SELECT * FROM reactions WHERE chat_jid = ? AND message_id = ? ORDER BY timestamp').all(row.chat_jid, row.id) as ReactionRow[]
		view.reactions = rs.map((r) => ({ emoji: r.emoji, by: describePerson(r.reactor_jid) }))
	}
	if (row.edited) view.edited = true
	if (deleted) view.deleted = true
	return view
}

type NameOf = (jid: string) => string

function rewriteWith(text: string | null, jids: string[], nameOf: NameOf): string | null {
	if (!text || !jids.length || !text.includes('@')) return text
	const map = new Map<string, string>()
	for (const j of jids) {
		const name = nameOf(j)
		const keys = new Set<string>([userPart(j)])
		const ph = phoneFromJid(j)
		if (ph) keys.add(ph)
		if (isPnJid(stripDevice(j))) {
			for (const r of db().query('SELECT lid FROM lid_map WHERE pn_jid = ?').all(stripDevice(j)) as { lid: string }[]) keys.add(userPart(r.lid))
		}
		for (const k of keys) map.set(k, name)
	}
	return text.replace(/@(\d{5,20})/g, (whole, digits: string) => {
		const n = map.get(digits)
		return n ? `@${n}` : whole
	})
}

export function rewriteMentions(text: string | null, mentionJids: string[]): string | null {
	return rewriteWith(text, mentionJids, (j) => describePerson(j).name)
}

export function formatTranscript(rows: MessageRow[]): string {
	const me = getMe()
	const cache = new Map<string, string>()
	const nameOf: NameOf = (jid) => {
		let n = cache.get(jid)
		if (n === undefined) {
			n = describePerson(jid).name
			cache.set(jid, n)
		}
		return n
	}
	const senderName = (r: MessageRow): string => {
		if (r.from_me) return 'You'
		const jid = r.sender_jid ?? (isGroupJid(r.chat_jid) ? null : r.chat_jid)
		if (!jid) return r.sender_name?.trim() || 'Unknown'
		const key = `${jid}|${r.sender_name ?? ''}`
		let n = cache.get(key)
		if (n === undefined) {
			n = describePerson(jid, r.sender_name).name
			cache.set(key, n)
		}
		return n
	}
	void me
	const flat = (s: string) => s.replace(/\s*\n\s*/g, ' ⏎ ')
	const sorted = rows.map((r, i) => ({ r, i })).sort((a, b) => a.r.timestamp - b.r.timestamp || a.i - b.i)
	const lines: string[] = []
	for (const { r } of sorted) {
		const text = r.text ? (rewriteWith(r.text, mentionJids(r), nameOf) ?? '') : ''
		const t = flat(text)
		let body: string
		if (r.deleted) body = '<deleted message>'
		else {
			switch (r.type) {
				case 'image':
				case 'video':
					body = t ? `<${r.type}> ${t}` : `<${r.type}>`
					break
				case 'audio':
					body = t ? `<audio> ${t}` : '<audio>'
					break
				case 'voice':
					body = '<voice note>'
					break
				case 'document':
					body = `<document${r.media_filename ? `: ${r.media_filename}` : ''}>${t ? ' ' + t : ''}`
					break
				case 'sticker':
					body = '<sticker>'
					break
				case 'poll':
					body = `<poll: ${t}>`
					break
				case 'location':
					body = `<location${t ? `: ${t}` : ''}>`
					break
				case 'contact':
					body = `<contact${t ? `: ${t}` : ''}>`
					break
				case 'system':
					body = `<system${t ? `: ${t}` : ''}>`
					break
				case 'reaction':
					body = `<reaction${t ? ` ${t}` : ''}>`
					break
				default:
					body = t || (r.media_mimetype ? '<media>' : '')
			}
		}
		let prefix = ''
		if (r.quoted_id && !r.deleted) {
			const qn = r.quoted_sender_jid ? nameOf(r.quoted_sender_jid) : 'message'
			let qt = flat(r.quoted_text ?? '')
			if (qt.length > 60) qt = qt.slice(0, 60) + '…'
			prefix = `(↩ ${qn}: "${qt}") `
		}
		lines.push(`[${formatTime(r.timestamp)}] ${senderName(r)}: ${prefix}${body}${r.edited && !r.deleted ? ' (edited)' : ''}`)
	}
	return lines.join('\n')
}

// ---------------------------------------------------------------- name matching

function norm(s: string): string {
	return s
		.normalize('NFD')
		.replace(/[̀-ͯ]/g, '')
		.toLowerCase()
		.replace(/\s+/g, ' ')
		.trim()
}

function levenshtein(a: string, b: string, max: number): number {
	if (Math.abs(a.length - b.length) > max) return max + 1
	let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
	for (let i = 1; i <= a.length; i++) {
		const cur = [i]
		let rowMin = i
		for (let j = 1; j <= b.length; j++) {
			const v = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1))
			cur[j] = v
			if (v < rowMin) rowMin = v
		}
		if (rowMin > max) return max + 1
		prev = cur
	}
	return prev[b.length]!
}
const tolerance = (len: number) => (len < 4 ? 0 : len < 8 ? 1 : 2)

/** Score a query against one normalised name. 0 = no match, 1 = exact. */
function scoreName(qn: string, qTokens: string[], nn: string): number {
	if (!nn) return 0
	if (nn === qn) return 1
	if (nn.startsWith(qn)) return 0.9
	const nTokens = nn.split(' ')
	if (qTokens.every((q) => nTokens.some((t) => t.startsWith(q)))) return 0.85
	if (qn.length >= 2 && nn.includes(qn)) return 0.7
	const whole = levenshtein(qn, nn, tolerance(qn.length))
	if (whole <= tolerance(qn.length) && qn.length >= 4) return Math.max(0.4, 0.6 - 0.05 * whole)
	let total = 0
	for (const q of qTokens) {
		if (q.length < 4) {
			if (!nTokens.includes(q)) return 0
			continue
		}
		const tol = tolerance(q.length)
		let best = tol + 1
		for (const t of nTokens) best = Math.min(best, t.startsWith(q) ? 0 : levenshtein(q, t, tol))
		if (best > tol) return 0
		total += best
	}
	return total > 0 ? Math.max(0.4, 0.55 - 0.05 * total) : 0
}

interface Cand {
	kind: EntityKind
	jid: string
	names: string[]
	phone: string | null
	activity: number
}

function collectCands(kinds: Set<EntityKind>): Cand[] {
	const chats = new Map<string, ChatRow>()
	for (const c of db().query('SELECT * FROM chats').all() as ChatRow[]) chats.set(c.jid, c)
	const lidToPn = new Map<string, string>()
	for (const r of db().query('SELECT lid, pn_jid FROM lid_map').all() as { lid: string; pn_jid: string }[]) lidToPn.set(r.lid, r.pn_jid)
	const out: Cand[] = []
	const act = (...jids: (string | null | undefined)[]) => Math.max(0, ...jids.map((j) => (j ? (chats.get(j)?.last_message_at ?? 0) : 0)))

	if (kinds.has('person')) {
		const groups = new Map<string, Cand>()
		const covered = new Set<string>()
		for (const r of db().query('SELECT * FROM contacts').all() as ContactRow[]) {
			const pn = r.phone ?? (isPnJid(r.jid) ? userPart(r.jid) : null) ?? (r.lid && lidToPn.has(r.lid) ? userPart(lidToPn.get(r.lid)!) : null) ?? (lidToPn.has(r.jid) ? userPart(lidToPn.get(r.jid)!) : null)
			const key = pn ?? r.jid
			let c = groups.get(key)
			if (!c) {
				c = { kind: 'person', jid: r.jid, names: [], phone: pn, activity: 0 }
				groups.set(key, c)
			}
			if (isPnJid(r.jid) && !isPnJid(c.jid)) c.jid = r.jid
			for (const n of [r.local_name, r.saved_name, r.verified_name, r.push_name]) if (n?.trim()) c.names.push(n.trim())
			c.activity = Math.max(c.activity, act(r.jid, r.lid, pn ? jidFromPhone(pn) : null))
			covered.add(r.jid)
			if (r.lid) covered.add(r.lid)
			if (pn) covered.add(jidFromPhone(pn))
		}
		out.push(...groups.values())
		for (const c of chats.values()) {
			if (c.type !== 'dm' || !c.name?.trim() || covered.has(c.jid)) continue
			out.push({ kind: 'person', jid: c.jid, names: [c.name.trim()], phone: phoneFromJid(c.jid), activity: c.last_message_at ?? 0 })
		}
	}
	if (kinds.has('group')) {
		const seen = new Map<string, Cand>()
		for (const g of db().query('SELECT jid, subject FROM groups').all() as { jid: string; subject: string | null }[]) {
			seen.set(g.jid, { kind: 'group', jid: g.jid, names: g.subject?.trim() ? [g.subject.trim()] : [], phone: null, activity: act(g.jid) })
		}
		for (const c of chats.values()) {
			if (c.type !== 'group') continue
			const s = seen.get(c.jid) ?? { kind: 'group' as const, jid: c.jid, names: [], phone: null, activity: act(c.jid) }
			if (c.name?.trim() && !s.names.includes(c.name.trim())) s.names.push(c.name.trim())
			seen.set(c.jid, s)
		}
		out.push(...[...seen.values()].filter((c) => c.names.length))
	}
	if (kinds.has('chat')) {
		for (const c of chats.values()) {
			if (c.type === 'dm' || c.type === 'group' || !c.name?.trim()) continue
			out.push({ kind: 'chat', jid: c.jid, names: [c.name.trim()], phone: null, activity: c.last_message_at ?? 0 })
		}
	}
	return out
}

function entityFor(jid: string, matched_by: ResolvedEntity['matched_by'], score = 1, nameHint?: string | null): ResolvedEntity {
	const id = stripDevice(jid)
	if (isGroupJid(id)) return { kind: 'group', jid: id, name: describeChat(id).name, number: null, matched_by, score }
	if (isPnJid(id) || isLidJid(id)) {
		const p = describePerson(id, nameHint)
		return { kind: 'person', jid: id, name: p.name, number: p.number, matched_by, score }
	}
	return { kind: 'chat', jid: id, name: describeChat(id).name, number: null, matched_by, score }
}

function kindOfJid(jid: string): EntityKind {
	const id = stripDevice(jid)
	return isGroupJid(id) ? 'group' : isPnJid(id) || isLidJid(id) ? 'person' : 'chat'
}

function nounFor(kinds: Set<EntityKind>): string {
	if (kinds.size === 1) return kinds.has('person') ? 'contacts' : kinds.has('group') ? 'groups' : 'chats'
	return 'contacts or groups'
}

export function resolve(input: string, opts?: ResolveOptions): ResolveResult {
	const raw = String(input ?? '').trim()
	const kinds = new Set<EntityKind>(opts?.kinds?.length ? opts.kinds : ['person', 'group', 'chat'])
	const limit = opts?.limit ?? 10
	const notFound = (): ResolveResult => {
		const what = kinds.size === 1 && kinds.has('group') ? 'group' : kinds.size === 1 && kinds.has('person') ? 'contact' : 'contact or group'
		return {
			status: 'not_found',
			input: raw,
			hint: `No ${what} named '${raw}'. Try a phone number with country code, or wa_find_contact.`
		}
	}
	if (!raw) return notFound()

	// 1. alias
	const al = db().query('SELECT jid FROM aliases WHERE alias = ? COLLATE NOCASE').get(raw) as { jid: string } | null
	if (al && kinds.has(kindOfJid(al.jid))) return { status: 'ok', match: entityFor(al.jid, 'alias') }

	// 2. raw jid
	if (raw.includes('@') && !/\s/.test(raw)) {
		if (kinds.has(kindOfJid(raw))) return { status: 'ok', match: entityFor(raw, 'jid') }
		return notFound()
	}

	// 3. phone number
	if (kinds.has('person')) {
		const phone = normalizePhone(raw, defaultCountryCode())
		if (phone) {
			const pn = jidFromPhone(phone)
			const rows = contactRowsFor(pn)
			const jid = rows.find((r) => isPnJid(r.jid))?.jid ?? rows[0]?.jid ?? pn
			const e = entityFor(jid, 'number')
			if (!e.number) e.number = `+${phone}`
			return { status: 'ok', match: e }
		}
	}

	// 4/5. names
	const qn = norm(raw)
	const qTokens = qn.split(' ').filter(Boolean)
	if (!qn) return notFound()
	const scored: { c: Cand; score: number }[] = []
	for (const c of collectCands(kinds)) {
		let best = 0
		for (const n of c.names) best = Math.max(best, scoreName(qn, qTokens, norm(n)))
		if (best > 0) scored.push({ c, score: best })
	}
	scored.sort((a, b) => b.score - a.score || b.c.activity - a.c.activity)
	const toEntity = (s: { c: Cand; score: number }): ResolvedEntity => {
		const e = entityFor(s.c.jid, s.score === 1 ? 'exact_name' : 'partial_name', Math.round(s.score * 100) / 100, s.c.names[0])
		if (!e.number && s.c.phone) e.number = `+${s.c.phone}`
		return e
	}
	if (!scored.length) return notFound()
	const exact = scored.filter((s) => s.score === 1)
	if (exact.length === 1) return { status: 'ok', match: toEntity(exact[0]!) }
	if (exact.length > 1) return { status: 'ambiguous', candidates: exact.slice(0, limit).map(toEntity) }

	const fuzzyAllowed = !opts?.forSend || getSetting('fuzzy_send')
	if (fuzzyAllowed) {
		const top = scored[0]!
		if (scored.length === 1 || top.score - scored[1]!.score >= 0.1) return { status: 'ok', match: toEntity(top) }
	}
	return { status: 'ambiguous', candidates: scored.slice(0, limit).map(toEntity) }
}

function candLabel(e: ResolvedEntity): string {
	return e.number ? `${e.name} (${e.number})` : e.name
}

export function requireOne(input: string, opts?: ResolveOptions): ResolvedEntity {
	const r = resolve(input, opts)
	if (r.status === 'ok') return r.match
	if (r.status === 'not_found') throw new UserError(r.hint ?? `No match for '${r.input}'.`)
	const kinds = new Set<EntityKind>(r.candidates.map((c) => c.kind))
	const list = r.candidates.map(candLabel).join(', ')
	if (r.candidates.every((c) => c.matched_by === 'partial_name') && opts?.forSend && !getSetting('fuzzy_send')) {
		throw new UserError(`"${input}" is not an exact match for any contact or group. Did you mean: ${list}? Use the full name or the number.`, r.candidates)
	}
	throw new UserError(`"${input}" matches ${r.candidates.length} ${nounFor(kinds)}: ${list}. Be more specific or use the number.`, r.candidates)
}

// ---------------------------------------------------------------- aliases & local names

export function setAlias(alias: string, jid: string): void {
	const a = String(alias ?? '').trim()
	if (!a) throw new UserError('Alias cannot be empty.')
	if (a.includes('@')) throw new UserError("Alias cannot contain '@'.")
	if (/^[+\d\s\-.()]+$/.test(a) && a.replace(/\D/g, '').length >= 7) throw new UserError('Alias cannot look like a phone number.')
	const j = stripDevice(String(jid ?? '').trim())
	if (!(isPnJid(j) || isLidJid(j) || isGroupJid(j)) || userPart(j) === '') {
		throw new UserError('An alias can only point to a person or a group.')
	}
	db()
		.query('INSERT INTO aliases (alias, jid, created_at) VALUES (?, ?, ?) ON CONFLICT(alias) DO UPDATE SET jid = excluded.jid')
		.run(a, j, Date.now())
}

export function deleteAlias(alias: string): boolean {
	return db().query('DELETE FROM aliases WHERE alias = ? COLLATE NOCASE').run(String(alias ?? '').trim()).changes > 0
}

export function listAliases(): { alias: string; target: PersonView | ChatView; kind: EntityKind }[] {
	const rows = db().query('SELECT alias, jid FROM aliases ORDER BY alias COLLATE NOCASE').all() as { alias: string; jid: string }[]
	return rows.map((r) => {
		const isGroup = isGroupJid(r.jid)
		return { alias: r.alias, target: isGroup ? describeChat(r.jid) : describePerson(r.jid), kind: (isGroup ? 'group' : 'person') as EntityKind }
	})
}

export function setLocalName(jid: string, name: string | null): void {
	const j = stripDevice(jid)
	if (!isPnJid(j) && !isLidJid(j)) throw new UserError('Local names can only be set for people.')
	const n = name?.trim() ? name.trim() : null
	const d = db()
	d.query('INSERT OR IGNORE INTO contacts (jid, lid, phone, updated_at) VALUES (?, ?, ?, ?)').run(j, isLidJid(j) ? j : null, isPnJid(j) ? userPart(j) : null, Date.now())
	const ids = new Set(contactRowsFor(j).map((r) => r.jid))
	ids.add(j)
	for (const id of ids) d.query('UPDATE contacts SET local_name = ?, updated_at = ? WHERE jid = ?').run(n, Date.now(), id)
}

export type { ChatType }
