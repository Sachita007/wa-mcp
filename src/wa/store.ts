/**
 * Persistence for everything WhatsApp: messages, reactions, mentions, chats, contacts, groups, LID mappings.
 * Bus events are emitted AFTER the surrounding transaction commits.
 */
import { mkdirSync, existsSync } from 'node:fs'
import { extname, join } from 'node:path'
import {
	BufferJSON,
	downloadMediaMessage,
	getContentType,
	isLidUser,
	isPnUser,
	normalizeMessageContent,
	toNumber,
	type Chat,
	type ChatUpdate,
	type Contact,
	type GroupMetadata,
	type GroupParticipant,
	type WAMessage,
	type WAMessageContent
} from 'baileys'
import { paths } from '../config.ts'
import { db, nowMs } from '../db/index.ts'
import { bus } from '../events.ts'
import { baileysLogger, childLogger } from '../logger.ts'
import { getSetting } from '../settings.ts'
import type { ChatType, MentionKind, MentionRow, MessageRow, ReactionRow } from '../types.ts'
import {
	canonicalChatJid,
	canonicalPerson,
	chatJidOf,
	chatTypeFromJid,
	classifyMessage,
	extractText,
	getMe,
	getMessageType,
	lookupLidForPn,
	lookupPnForLid,
	myJidSet,
	normJid,
	normalizeMessage,
	phoneFromJid,
	senderOf,
	type MeInfo
} from './normalize.ts'

const log = childLogger('wa-store')

export type StoreSource = 'live' | 'history' | 'sent'

// ---------- LID mapping ----------

/** Record LID <-> PN mapping and merge contacts / rows accordingly. Argument order is tolerant. */
export function recordLidMapping(lidArg: string, pnArg: string): void {
	let lid = normJid(lidArg)
	let pn = normJid(pnArg)
	if (!lid || !pn) return
	if (isPnUser(lid) && isLidUser(pn)) [lid, pn] = [pn, lid]
	if (!isLidUser(lid) || !isPnUser(pn)) return
	const d = db()
	const existing = d.query('SELECT pn_jid FROM lid_map WHERE lid = ?').get(lid) as { pn_jid: string } | null
	if (existing?.pn_jid === pn) return
	const phone = phoneFromJid(pn)
	d.transaction(() => {
		d.query('INSERT INTO lid_map (lid, pn_jid, updated_at) VALUES (?, ?, ?) ON CONFLICT(lid) DO UPDATE SET pn_jid = excluded.pn_jid, updated_at = excluded.updated_at').run(lid, pn, nowMs())
		type C = { jid: string; saved_name: string | null; push_name: string | null; verified_name: string | null; local_name: string | null; is_business: number }
		const lidRow = d.query('SELECT * FROM contacts WHERE jid = ?').get(lid) as C | null
		const pnRow = d.query('SELECT * FROM contacts WHERE jid = ?').get(pn) as C | null
		if (lidRow || pnRow) {
			d.query(
				`INSERT INTO contacts (jid, lid, phone, saved_name, push_name, verified_name, local_name, is_business, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(jid) DO UPDATE SET lid = excluded.lid, phone = excluded.phone,
				   saved_name = COALESCE(saved_name, excluded.saved_name), push_name = COALESCE(push_name, excluded.push_name),
				   verified_name = COALESCE(verified_name, excluded.verified_name), local_name = COALESCE(local_name, excluded.local_name),
				   is_business = MAX(is_business, excluded.is_business), updated_at = excluded.updated_at`
			).run(pn, lid, phone, lidRow?.saved_name ?? null, lidRow?.push_name ?? null, lidRow?.verified_name ?? null, lidRow?.local_name ?? null, lidRow?.is_business ?? 0, nowMs())
			if (lidRow) d.query('DELETE FROM contacts WHERE jid = ?').run(lid)
		}
		// Re-key rows that were stored under the LID before the mapping was known.
		d.query('UPDATE messages SET sender_jid = ?, sender_phone = ? WHERE sender_jid = ?').run(pn, phone, lid)
		d.query('UPDATE OR IGNORE messages SET chat_jid = ? WHERE chat_jid = ?').run(pn, lid)
		d.query('UPDATE OR IGNORE mentions SET chat_jid = ? WHERE chat_jid = ?').run(pn, lid)
		d.query('UPDATE mentions SET sender_jid = ? WHERE sender_jid = ?').run(pn, lid)
		d.query('UPDATE OR IGNORE reactions SET chat_jid = ? WHERE chat_jid = ?').run(pn, lid)
		d.query('UPDATE OR IGNORE reactions SET reactor_jid = ? WHERE reactor_jid = ?').run(pn, lid)
		d.query('UPDATE OR IGNORE group_participants SET participant_jid = ?, phone = ? WHERE participant_jid = ?').run(pn, phone, lid)
		const lidChat = d.query('SELECT * FROM chats WHERE jid = ?').get(lid) as { name: string | null; unread_count: number; last_message_at: number | null; archived: number; muted_until: number | null } | null
		if (lidChat) {
			d.query(
				`INSERT INTO chats (jid, type, name, unread_count, last_message_at, archived, muted_until, updated_at) VALUES (?, 'dm', ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(jid) DO UPDATE SET name = COALESCE(name, excluded.name), unread_count = MAX(unread_count, excluded.unread_count),
				   last_message_at = MAX(COALESCE(last_message_at, 0), COALESCE(excluded.last_message_at, 0)), updated_at = excluded.updated_at`
			).run(pn, lidChat.name, lidChat.unread_count, lidChat.last_message_at, lidChat.archived, lidChat.muted_until, nowMs())
			d.query('DELETE FROM chats WHERE jid = ?').run(lid)
		}
	})()
}

function captureKeyMappings(key: WAMessage['key']) {
	const pairs: [string | null | undefined, string | null | undefined][] = [
		[key.remoteJid, key.remoteJidAlt],
		[key.participant, key.participantAlt]
	]
	for (const [a, b] of pairs) {
		if (!a || !b) continue
		try {
			recordLidMapping(a, b)
		} catch (err) {
			log.debug({ err }, 'lid mapping capture failed')
		}
	}
}

// ---------- contacts ----------

interface ContactFields {
	saved_name?: string | null
	push_name?: string | null
	verified_name?: string | null
	is_business?: boolean
	lid?: string | null
}

/** Insert-or-merge a contact keyed by canonical jid. Null/undefined fields never overwrite existing data. */
export function touchContact(jidArg: string, f: ContactFields = {}): void {
	const jid = canonicalPerson(jidArg)
	if (!jid || !(isPnUser(jid) || isLidUser(jid))) return
	const lid = isLidUser(jid) ? jid : (normJid(f.lid) ?? lookupLidForPn(jid))
	db()
		.query(
			`INSERT INTO contacts (jid, lid, phone, saved_name, push_name, verified_name, local_name, is_business, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)
			 ON CONFLICT(jid) DO UPDATE SET
			   lid = COALESCE(excluded.lid, lid), phone = COALESCE(excluded.phone, phone),
			   saved_name = COALESCE(excluded.saved_name, saved_name), push_name = COALESCE(excluded.push_name, push_name),
			   verified_name = COALESCE(excluded.verified_name, verified_name),
			   is_business = MAX(is_business, excluded.is_business), updated_at = excluded.updated_at`
		)
		.run(jid, lid, phoneFromJid(jid), f.saved_name || null, f.push_name || null, f.verified_name || null, f.is_business || f.verified_name ? 1 : 0, nowMs())
}

/** Apply Baileys contacts (contacts.upsert / contacts.update / history). */
export function upsertContacts(contacts: Partial<Contact>[]): void {
	const d = db()
	d.transaction(() => {
		for (const c of contacts) {
			try {
				const id = normJid(c.id)
				if (!id) continue
				if (!(isPnUser(id) || isLidUser(id))) continue
				const pn = normJid(c.phoneNumber) ?? (isPnUser(id) ? id : null)
				const lid = normJid(c.lid) ?? (isLidUser(id) ? id : null)
				if (pn && lid) recordLidMapping(lid, pn)
				touchContact(pn ?? id, { saved_name: c.name, push_name: c.notify, verified_name: c.verifiedName, lid })
			} catch (err) {
				log.warn({ err }, 'contact upsert failed')
			}
		}
	})()
}

// ---------- chats ----------

interface ChatFields {
	name?: string | null
	unread_count?: number | null
	last_message_at?: number | null
	archived?: boolean | null
	muted_until?: number | null
}

function upsertChatRow(jid: string, type: ChatType, f: ChatFields) {
	const d = db()
	d.query('INSERT OR IGNORE INTO chats (jid, type, name, unread_count, last_message_at, archived, muted_until, updated_at) VALUES (?, ?, NULL, 0, NULL, 0, NULL, ?)').run(jid, type, nowMs())
	const sets: string[] = ['updated_at = ?']
	const vals: (string | number | null)[] = [nowMs()]
	if (f.name != null && f.name !== '') (sets.push('name = ?'), vals.push(f.name))
	if (f.unread_count != null) (sets.push('unread_count = ?'), vals.push(Math.max(0, f.unread_count)))
	if (f.last_message_at != null && f.last_message_at > 0) (sets.push('last_message_at = MAX(COALESCE(last_message_at, 0), ?)'), vals.push(f.last_message_at))
	if (f.archived != null) (sets.push('archived = ?'), vals.push(f.archived ? 1 : 0))
	if (f.muted_until !== undefined) (sets.push('muted_until = ?'), vals.push(f.muted_until))
	d.query(`UPDATE chats SET ${sets.join(', ')} WHERE jid = ?`).run(...vals, jid)
}

function muteToSeconds(v: unknown): number | null | undefined {
	if (v === undefined) return undefined
	if (v === null) return null
	const n = toNumber(v as Parameters<typeof toNumber>[0])
	if (n === 0) return null
	if (n < 0) return 32503680000 // muted forever
	return n > 1e11 ? Math.floor(n / 1000) : n
}

/** Apply chats from history sync / chats.upsert / chats.update. */
export function upsertChats(chats: (Chat | ChatUpdate)[]): void {
	db().transaction(() => {
		for (const c of chats) {
			try {
				const jid = canonicalChatJid(c.id)
				if (!jid) continue
				upsertChatRow(jid, chatTypeFromJid(jid), {
					name: c.name ?? null,
					unread_count: c.unreadCount ?? null,
					last_message_at: c.conversationTimestamp != null ? toNumber(c.conversationTimestamp) : null,
					archived: c.archived ?? null,
					muted_until: muteToSeconds(c.muteEndTime)
				})
			} catch (err) {
				log.warn({ err }, 'chat upsert failed')
			}
		}
	})()
}

// ---------- groups ----------

function participantJid(p: GroupParticipant): { jid: string; phone: string | null } {
	const id = normJid(p.id) ?? p.id
	const pn = normJid(p.phoneNumber) ?? (isPnUser(id) ? id : null)
	const lid = normJid(p.lid) ?? (isLidUser(id) ? id : null)
	if (pn && lid) recordLidMapping(lid, pn)
	const jid = pn ?? canonicalPerson(id) ?? id
	return { jid, phone: phoneFromJid(jid) }
}

function adminOf(p: GroupParticipant): 'admin' | 'superadmin' | null {
	if (p.admin === 'admin' || p.admin === 'superadmin') return p.admin
	if (p.isSuperAdmin) return 'superadmin'
	if (p.isAdmin) return 'admin'
	return null
}

/** Upsert group + participants from Baileys GroupMetadata. */
export function upsertGroupMetadata(meta: GroupMetadata): void {
	const d = db()
	d.transaction(() => {
		const owner = normJid(meta.ownerPn) ?? canonicalPerson(meta.owner)
		d.query(
			`INSERT INTO groups (jid, subject, description, owner_jid, created_at_wa, size, announce, restrict, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(jid) DO UPDATE SET subject = excluded.subject, description = excluded.description, owner_jid = excluded.owner_jid,
			   created_at_wa = excluded.created_at_wa, size = excluded.size, announce = excluded.announce, restrict = excluded.restrict, updated_at = excluded.updated_at`
		).run(meta.id, meta.subject ?? null, meta.desc ?? null, owner, meta.creation ?? null, meta.size ?? meta.participants?.length ?? null, meta.announce ? 1 : 0, meta.restrict ? 1 : 0, nowMs())
		upsertChatRow(meta.id, 'group', { name: meta.subject })
		if (meta.participants) {
			d.query('DELETE FROM group_participants WHERE group_jid = ?').run(meta.id)
			const ins = d.query('INSERT OR REPLACE INTO group_participants (group_jid, participant_jid, phone, admin) VALUES (?, ?, ?, ?)')
			for (const p of meta.participants) {
				const { jid, phone } = participantJid(p)
				ins.run(meta.id, jid, phone, adminOf(p))
				if (p.notify || p.name) touchContact(jid, { push_name: p.notify, saved_name: p.name })
			}
		}
	})()
}

/** Apply a partial group update (groups.update). Returns the changed column map for event payloads. */
export function patchGroup(jid: string, u: Partial<GroupMetadata>): Record<string, unknown> {
	const d = db()
	const changes: Record<string, unknown> = {}
	d.query('INSERT OR IGNORE INTO groups (jid, updated_at) VALUES (?, ?)').run(jid, nowMs())
	const set = (col: string, v: string | number | null, key: string, raw: unknown) => {
		d.query(`UPDATE groups SET ${col} = ?, updated_at = ? WHERE jid = ?`).run(v, nowMs(), jid)
		changes[key] = raw
	}
	if (u.subject !== undefined) {
		set('subject', u.subject, 'subject', u.subject)
		upsertChatRow(jid, 'group', { name: u.subject })
	}
	if (u.desc !== undefined) set('description', u.desc ?? null, 'description', u.desc)
	if (u.announce !== undefined) set('announce', u.announce ? 1 : 0, 'announce', u.announce)
	if (u.restrict !== undefined) set('restrict', u.restrict ? 1 : 0, 'restrict', u.restrict)
	if (u.size !== undefined) set('size', u.size, 'size', u.size)
	return changes
}

/** Apply group-participants.update to group_participants. Returns participant jids (PN preferred). */
export function applyParticipantsUpdate(groupJid: string, action: 'add' | 'remove' | 'promote' | 'demote' | 'modify', participants: GroupParticipant[]): string[] {
	const d = db()
	const jids: string[] = []
	d.transaction(() => {
		for (const p of participants) {
			const { jid, phone } = participantJid(p)
			jids.push(jid)
			// the participant may be stored under its LID before a mapping was known
			const alts = [normJid(p.id), normJid(p.lid)].filter((x): x is string => !!x && x !== jid)
			if (action === 'add') {
				d.query('INSERT OR REPLACE INTO group_participants (group_jid, participant_jid, phone, admin) VALUES (?, ?, ?, ?)').run(groupJid, jid, phone, adminOf(p))
			} else if (action === 'remove') {
				for (const j of [jid, ...alts]) d.query('DELETE FROM group_participants WHERE group_jid = ? AND participant_jid = ?').run(groupJid, j)
			} else if (action === 'promote' || action === 'demote') {
				const admin = action === 'promote' ? 'admin' : null
				for (const j of [jid, ...alts]) d.query('UPDATE group_participants SET admin = ? WHERE group_jid = ? AND participant_jid = ?').run(admin, groupJid, j)
			}
		}
		if (action === 'add' || action === 'remove') {
			d.query('UPDATE groups SET size = (SELECT COUNT(*) FROM group_participants WHERE group_jid = ?), updated_at = ? WHERE jid = ?').run(groupJid, nowMs(), groupJid)
		}
	})()
	return jids
}

// ---------- message lookup ----------

function jidCandidates(jid: string): string[] {
	const out = new Set<string>([jid])
	const n = normJid(jid)
	if (n) {
		out.add(n)
		if (isLidUser(n)) {
			const pn = lookupPnForLid(n)
			if (pn) out.add(pn)
		} else if (isPnUser(n)) {
			const lid = lookupLidForPn(n)
			if (lid) out.add(lid)
		}
	}
	return [...out]
}

/** Raw WAMessage for a stored message (from messages.raw), or null if not stored/raw disabled. */
export function getRawMessage(chatJid: string, id: string): WAMessage | null {
	for (const c of jidCandidates(chatJid)) {
		const r = db().query('SELECT raw FROM messages WHERE chat_jid = ? AND id = ?').get(c, id) as { raw: string | null } | null
		if (r?.raw) {
			try {
				return JSON.parse(r.raw, BufferJSON.reviver) as WAMessage
			} catch (err) {
				log.warn({ err }, 'corrupt raw message')
			}
		}
	}
	return null
}

/** Stored message row, or null. */
export function getMessageRow(chatJid: string, id: string): MessageRow | null {
	for (const c of jidCandidates(chatJid)) {
		const r = db().query('SELECT rowid, * FROM messages WHERE chat_jid = ? AND id = ?').get(c, id) as MessageRow | null
		if (r) return r
	}
	return null
}

// ---------- mentions ----------

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function keywordRegexes(): RegExp[] {
	return getSetting('mention_keywords')
		.map(k => k.trim())
		.filter(Boolean)
		.map(k => new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRe(k)}(?![\\p{L}\\p{N}_])`, 'iu'))
}

function detectMentionKinds(row: { from_me: number; text: string | null; mentions: string; quoted_sender_jid: string | null }, mine: Set<string>, kw: RegExp[]): MentionKind[] {
	if (row.from_me || (mine.size === 0 && kw.length === 0)) return []
	const kinds: MentionKind[] = []
	const isMine = (j: string | null | undefined) => {
		const n = normJid(j)
		return !!n && mine.has(n)
	}
	let mentioned: string[] = []
	try {
		mentioned = JSON.parse(row.mentions) as string[]
	} catch {}
	if (mentioned.some(isMine)) kinds.push('mention')
	if (isMine(row.quoted_sender_jid)) kinds.push('reply')
	if (row.text && kw.some(r => r.test(row.text!))) kinds.push('keyword')
	return kinds
}

// ---------- reactions ----------

/** Apply a reaction; returns the event payload if something changed. */
function applyReaction(chatJid: string, messageId: string, reactor: string, emoji: string, tsSec: number): (ReactionRow & { removed: boolean }) | null {
	const d = db()
	const cur = d.query('SELECT emoji, timestamp FROM reactions WHERE chat_jid = ? AND message_id = ? AND reactor_jid = ?').get(chatJid, messageId, reactor) as { emoji: string; timestamp: number } | null
	if (!emoji) {
		if (!cur) return null
		d.query('DELETE FROM reactions WHERE chat_jid = ? AND message_id = ? AND reactor_jid = ?').run(chatJid, messageId, reactor)
		return { chat_jid: chatJid, message_id: messageId, reactor_jid: reactor, emoji: cur.emoji, timestamp: tsSec, removed: true }
	}
	if (cur && (cur.emoji === emoji || cur.timestamp > tsSec)) return null
	d.query(
		'INSERT INTO reactions (chat_jid, message_id, reactor_jid, emoji, timestamp) VALUES (?, ?, ?, ?, ?) ON CONFLICT(chat_jid, message_id, reactor_jid) DO UPDATE SET emoji = excluded.emoji, timestamp = excluded.timestamp'
	).run(chatJid, messageId, reactor, emoji, tsSec)
	return { chat_jid: chatJid, message_id: messageId, reactor_jid: reactor, emoji, timestamp: tsSec, removed: false }
}

/**
 * Apply a reaction from a messages.reaction event. `key` is the reacted-to message, `reactionKey` the key of the
 * reaction message (identifies the reactor).
 */
export function storeReaction(
	key: WAMessage['key'],
	reaction: { key?: WAMessage['key'] | null; text?: string | null; senderTimestampMs?: unknown },
	opts: { source: StoreSource }
): void {
	const me = getMe()
	const chat = canonicalChatJid(key.remoteJid, key.remoteJidAlt)
	const rk = reaction.key ?? undefined
	if (!chat || !key.id) return
	const reactor = rk?.fromMe ? normJid(me?.jid) : rk?.participant ? canonicalPerson(rk.participant, (rk as WAMessage['key']).participantAlt) : canonicalChatJid(rk?.remoteJid ?? key.remoteJid, (rk as WAMessage['key'] | undefined)?.remoteJidAlt ?? key.remoteJidAlt)
	if (!reactor) return
	const tsMs = reaction.senderTimestampMs ? toNumber(reaction.senderTimestampMs as Parameters<typeof toNumber>[0]) : Date.now()
	const ev = db().transaction(() => applyReaction(chat, key.id!, reactor, reaction.text ?? '', Math.floor(tsMs / 1000)))()
	if (ev && opts.source !== 'history') bus.emit('reaction', ev)
}

// ---------- edits / revokes ----------

/** Apply an edit to a stored message. Returns the updated row when something changed. */
export function applyEdit(chatJid: string, id: string, newContent: WAMessageContent, opts: { source: StoreSource }): MessageRow | null {
	const row = getMessageRow(chatJid, id)
	if (!row) return null
	const text = extractText(newContent)
	if (text === row.text && row.edited) return null
	db().query('UPDATE messages SET text = ?, edited = 1 WHERE rowid = ?').run(text, row.rowid!)
	const updated = { ...row, text, edited: 1, raw: null }
	if (opts.source !== 'history') bus.emit('message.updated', updated)
	return updated
}

/** Mark a message as revoked. Returns true when a row changed. */
export function applyRevoke(chatJid: string, id: string, opts: { source: StoreSource }): boolean {
	const row = getMessageRow(chatJid, id)
	if (!row || row.deleted) return false
	db().query('UPDATE messages SET deleted = 1 WHERE rowid = ?').run(row.rowid!)
	if (opts.source !== 'history') bus.emit('message.deleted', { chat_jid: row.chat_jid, id })
	return true
}

// ---------- messages ----------

const INSERT_MESSAGE = `INSERT OR IGNORE INTO messages
 (id, chat_jid, sender_jid, sender_phone, sender_name, from_me, timestamp, type, text, quoted_id, quoted_sender_jid, quoted_text, mentions,
  media_mimetype, media_size, media_filename, media_path, edited, deleted, raw, created_at)
 VALUES ($id, $chat_jid, $sender_jid, $sender_phone, $sender_name, $from_me, $timestamp, $type, $text, $quoted_id, $quoted_sender_jid, $quoted_text, $mentions,
  $media_mimetype, $media_size, $media_filename, $media_path, $edited, $deleted, $raw, $created_at)`

/** Normalize + persist messages (insert or ignore duplicates). Returns newly stored rows (raw omitted). */
export function storeMessages(msgs: WAMessage[], opts: { source: StoreSource }): MessageRow[] {
	const d = db()
	const me = getMe()
	const mine = myJidSet(me)
	const kw = keywordRegexes()
	const storeRaw = getSetting('store_raw')
	const live = opts.source === 'live'
	const emits: (() => void)[] = []
	const stored: MessageRow[] = []
	const mediaJobs: WAMessage[] = []

	d.transaction(() => {
		for (const msg of msgs) {
			try {
				processOne(msg)
			} catch (err) {
				log.warn({ err, id: msg.key?.id }, 'failed to store message')
			}
		}
	})()

	for (const e of emits) {
		try {
			e()
		} catch (err) {
			log.warn({ err }, 'event emit failed')
		}
	}
	if (live) {
		for (const m of mediaJobs) {
			saveMediaForMessage(m).catch(err => log.warn({ err, id: m.key.id }, 'media auto-download failed'))
		}
	}
	return stored

	function processOne(msg: WAMessage) {
		if (!msg.key?.id || !msg.key.remoteJid) return
		captureKeyMappings(msg.key)
		const action = classifyMessage(msg)
		const chat = chatJidOf(msg)
		if (!chat) return
		switch (action.kind) {
			case 'ignore':
				return
			case 'reaction': {
				const s = senderOf(msg, me)
				if (!s.jid) return
				const ev = applyReaction(chat, action.targetId, s.jid, action.emoji, Math.floor(action.timestampMs / 1000))
				if (ev && opts.source !== 'history') emits.push(() => bus.emit('reaction', ev))
				return
			}
			case 'edit': {
				applyEdit(chat, action.targetId, action.content, opts)
				return
			}
			case 'revoke':
				applyRevoke(chat, action.targetId, opts)
				return
			case 'message':
				break
		}

		const n = normalizeMessage(msg, me)
		if (!n) return
		const createdAt = nowMs()
		const raw = storeRaw ? JSON.stringify(msg, BufferJSON.replacer) : null
		const res = d.query(INSERT_MESSAGE).run({ ...n, raw, created_at: createdAt })
		if (res.changes === 0) return
		const row: MessageRow = { ...n, rowid: Number(res.lastInsertRowid), created_at: createdAt, raw: null }
		stored.push(row)

		upsertChatRow(n.chat_jid, chatTypeFromJid(n.chat_jid), { last_message_at: n.timestamp })
		if (!n.from_me && n.sender_jid && msg.pushName) touchContact(n.sender_jid, { push_name: msg.pushName })

		if (!n.from_me && opts.source !== 'sent') {
			for (const kind of detectMentionKinds(n, mine, kw)) {
				const r = d
					.query('INSERT OR IGNORE INTO mentions (chat_jid, message_id, sender_jid, kind, timestamp, read) VALUES (?, ?, ?, ?, ?, ?)')
					.run(n.chat_jid, n.id, n.sender_jid, kind, n.timestamp, live ? 0 : 1)
				if (r.changes > 0 && live) {
					const mrow = d.query('SELECT * FROM mentions WHERE id = ?').get(Number(r.lastInsertRowid)) as MentionRow
					emits.push(() => bus.emit('mention', mrow))
				}
			}
		}

		if (live || opts.source === 'sent') emits.push(() => bus.emit('message.received', row))
		if (live && ['image', 'video', 'audio', 'voice', 'document', 'sticker'].includes(n.type)) mediaJobs.push(msg)
	}
}

// ---------- media ----------

const MIME_EXT: Record<string, string> = {
	'image/jpeg': 'jpg',
	'image/png': 'png',
	'image/webp': 'webp',
	'image/gif': 'gif',
	'video/mp4': 'mp4',
	'video/3gpp': '3gp',
	'audio/ogg': 'ogg',
	'audio/mpeg': 'mp3',
	'audio/mp4': 'm4a',
	'audio/aac': 'aac',
	'application/pdf': 'pdf',
	'application/zip': 'zip',
	'text/plain': 'txt'
}

const safeSegment = (s: string) => s.replace(/[^\w.@-]/g, '_').slice(0, 120) || '_'

/**
 * Download a message's media to paths().media/<chat>/<id>.<ext> and record media_path.
 * Without `force`, honours settings.media_auto_download and media_max_mb. Returns the path or null when skipped.
 * Throws on download failure.
 */
export async function saveMediaForMessage(msg: WAMessage, opts: { force?: boolean } = {}): Promise<string | null> {
	const content = normalizeMessageContent(msg.message)
	if (!content) return null
	const type = getMessageType(content)
	const kind = type === 'voice' ? 'audio' : type
	if (!['image', 'video', 'audio', 'document', 'sticker'].includes(kind)) return null
	if (!opts.force && !getSetting('media_auto_download')[kind as 'image']) return null
	const ct = getContentType(content)!
	const inner = (content as Record<string, unknown>)[ct] as { fileLength?: Parameters<typeof toNumber>[0]; mimetype?: string | null; fileName?: string | null } | undefined
	const size = inner?.fileLength != null ? toNumber(inner.fileLength) : 0
	if (!opts.force && size > getSetting('media_max_mb') * 1024 * 1024) return null

	const chat = chatJidOf(msg)
	const id = msg.key.id
	if (!chat || !id) return null
	const existing = getMessageRow(chat, id)?.media_path
	if (existing && existsSync(existing)) return existing

	const { wa } = await import('./client.ts')
	const buf = await downloadMediaMessage(msg, 'buffer', {}, { logger: baileysLogger, reuploadRequest: wa.sock.updateMediaMessage })
	const ext = (inner?.mimetype && MIME_EXT[inner.mimetype.split(';')[0]!.trim()]) || extname(inner?.fileName ?? '').replace('.', '') || 'bin'
	const dir = join(paths().media, safeSegment(chat))
	mkdirSync(dir, { recursive: true })
	const file = join(dir, `${safeSegment(id)}.${ext}`)
	await Bun.write(file, buf)
	db().query('UPDATE messages SET media_path = ? WHERE chat_jid = ? AND id = ?').run(file, chat, id)
	return file
}
