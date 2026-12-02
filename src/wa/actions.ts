// All functions take already-resolved JIDs (resolution from numbers/names happens in src/resolve, called by MCP tools).
import { existsSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import { downloadMediaMessage } from 'baileys'
import type { AnyMessageContent, GroupMetadata, MiscMessageGenerationOptions, WAMessage, WAMessageKey, WAPresence } from 'baileys'
import { paths } from '../config.ts'
import { db, nowMs } from '../db/index.ts'
import { baileysLogger, childLogger } from '../logger.ts'
import type { GroupRow, MessageRow } from '../types.ts'
import { UserError } from '../types.ts'
import { wa } from './client.ts'
import { acquireSendSlot } from './ratelimit.ts'
import { getMessageRow, getRawMessage, storeMessages, upsertGroupMetadata } from './store.ts'

const log = childLogger('actions')

export interface SentRef {
	id: string
	chat_jid: string
	timestamp: number
}

export type MediaKind = 'image' | 'video' | 'audio' | 'voice' | 'document' | 'sticker'

// ---------- helpers ----------

/** Map Baileys/Boom errors to UserError. */
function mapError(e: unknown): never {
	if (e instanceof UserError) throw e
	const err = e as { message?: string; output?: { statusCode?: number }; data?: { code?: number | string } | number; statusCode?: number }
	const msg = String(err?.message ?? e)
	const code = Number(err?.output?.statusCode ?? err?.statusCode ?? (typeof err?.data === 'number' ? err.data : err?.data?.code))
	if (/not-authorized|forbidden/i.test(msg) || code === 401 || code === 403) {
		throw new UserError('Not allowed: you are not an admin of this group (or lack permission for this action).', { cause: msg })
	}
	if (/item-not-found/i.test(msg) || code === 404) throw new UserError('Not found on WhatsApp (the chat, group or message may no longer exist).', { cause: msg })
	if (/not-acceptable/i.test(msg) || code === 406) throw new UserError('WhatsApp rejected the request (not acceptable).', { cause: msg })
	if (/conflict/i.test(msg) || code === 409) throw new UserError('WhatsApp reported a conflict (already done or already a member).', { cause: msg })
	if (/rate-overlimit/i.test(msg) || code === 429) throw new UserError('WhatsApp rate limit hit. Slow down and try again later.', { cause: msg })
	if (/timed out|timeout/i.test(msg)) throw new UserError('WhatsApp did not respond in time. Try again.', { cause: msg })
	throw new UserError(`WhatsApp request failed: ${msg}`, { cause: msg })
}

async function guard<T>(fn: () => Promise<T>): Promise<T> {
	try {
		return await fn()
	} catch (e) {
		return mapError(e)
	}
}

function quotedFor(chatJid: string, id: string): WAMessage {
	const raw = getRawMessage(chatJid, id)
	if (!raw) throw new UserError(`Cannot reply: the original message (${id}) isn't stored with raw data, so it can't be quoted.`)
	return raw
}

/** Send content (rate limited) and persist the result. */
async function send(chatJid: string, content: AnyMessageContent, options?: MiscMessageGenerationOptions): Promise<SentRef> {
	const sock = wa.sock
	await acquireSendSlot()
	const sent = await guard(() => sock.sendMessage(chatJid, content, options))
	if (!sent) throw new UserError('WhatsApp did not return the sent message.')
	try {
		storeMessages([sent], { source: 'sent' })
	} catch (e) {
		log.warn({ err: e }, 'failed to store sent message')
	}
	const ts = Number(sent.messageTimestamp ?? Math.floor(Date.now() / 1000))
	return { id: sent.key.id!, chat_jid: sent.key.remoteJid ?? chatJid, timestamp: ts }
}

function keyFromRow(row: MessageRow): WAMessageKey {
	let participant: string | undefined
	if (!row.from_me && row.chat_jid.endsWith('@g.us') && row.sender_jid) participant = row.sender_jid
	return { remoteJid: row.chat_jid, id: row.id, fromMe: !!row.from_me, ...(participant ? { participant } : {}) }
}

/** Key for a stored message (from raw if possible, else constructed from row). */
function keyFor(chatJid: string, id: string): { key: WAMessageKey; row: MessageRow | null } {
	const row = getMessageRow(chatJid, id)
	const raw = getRawMessage(chatJid, id)
	if (raw?.key) return { key: raw.key, row }
	if (!row) throw new UserError(`Message ${id} not found in this chat's stored history.`)
	return { key: keyFromRow(row), row }
}

const MIME: Record<string, string> = {
	pdf: 'application/pdf',
	txt: 'text/plain',
	csv: 'text/csv',
	json: 'application/json',
	zip: 'application/zip',
	doc: 'application/msword',
	docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
	xls: 'application/vnd.ms-excel',
	xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
	ppt: 'application/vnd.ms-powerpoint',
	pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	png: 'image/png',
	gif: 'image/gif',
	webp: 'image/webp',
	mp4: 'video/mp4',
	mov: 'video/quicktime',
	mkv: 'video/x-matroska',
	webm: 'video/webm',
	mp3: 'audio/mpeg',
	ogg: 'audio/ogg; codecs=opus',
	opus: 'audio/ogg; codecs=opus',
	m4a: 'audio/mp4',
	wav: 'audio/wav',
	vcf: 'text/vcard'
}

export function guessMimetype(nameOrPath: string): string | undefined {
	const ext = extname(nameOrPath.split('?')[0]!).slice(1).toLowerCase()
	return MIME[ext]
}

function extFromMime(mime: string | null | undefined): string {
	if (!mime) return 'bin'
	const base = mime.split(';')[0]!.trim().toLowerCase()
	for (const [ext, m] of Object.entries(MIME)) if (m.split(';')[0] === base) return ext === 'jpeg' ? 'jpg' : ext
	const sub = base.split('/')[1]
	return sub ? sub.replace(/[^a-z0-9]/g, '') || 'bin' : 'bin'
}

const safeId = (s: string) => s.replace(/[^a-zA-Z0-9._-]/g, '_')

// ---------- sending ----------

export async function sendText(chatJid: string, text: string, opts?: { replyToId?: string; mentions?: string[] }): Promise<SentRef> {
	const quoted = opts?.replyToId ? quotedFor(chatJid, opts.replyToId) : undefined
	const content: AnyMessageContent = opts?.mentions?.length ? { text, mentions: opts.mentions } : { text }
	return send(chatJid, content, quoted ? { quoted } : undefined)
}

export async function sendMedia(
	chatJid: string,
	media: { path?: string; url?: string; kind: MediaKind; caption?: string; filename?: string; mimetype?: string; replyToId?: string; mentions?: string[] }
): Promise<SentRef> {
	if (!media.path && !media.url) throw new UserError('Provide either a local file path or a URL for the media.')
	let src: { url: string } | Buffer
	let nameHint: string
	if (media.path) {
		const f = Bun.file(media.path)
		if (!(await f.exists())) throw new UserError(`File not found: ${media.path}`)
		src = Buffer.from(await f.arrayBuffer())
		nameHint = media.path
	} else {
		src = { url: media.url! }
		nameHint = media.url!
	}
	const mimetype = media.mimetype ?? guessMimetype(nameHint)
	const caption = media.caption
	const mentions = media.mentions?.length ? { mentions: media.mentions } : {}
	let content: AnyMessageContent
	switch (media.kind) {
		case 'image':
			content = { image: src, caption, ...(mimetype ? { mimetype } : {}), ...mentions }
			break
		case 'video':
			content = { video: src, caption, ...(mimetype ? { mimetype } : {}), ...mentions }
			break
		case 'audio':
			content = { audio: src, ...(mimetype ? { mimetype } : {}) }
			break
		case 'voice':
			content = { audio: src, ptt: true, mimetype: mimetype ?? 'audio/ogg; codecs=opus' }
			break
		case 'sticker':
			content = { sticker: src }
			break
		case 'document': {
			const fileName = media.filename ?? basename(nameHint.split('?')[0]!) ?? 'file'
			content = { document: src, mimetype: mimetype ?? 'application/octet-stream', fileName, caption, ...mentions }
			break
		}
	}
	const quoted = media.replyToId ? quotedFor(chatJid, media.replyToId) : undefined
	return send(chatJid, content, quoted ? { quoted } : undefined)
}

export async function sendLocation(chatJid: string, loc: { latitude: number; longitude: number; name?: string; address?: string }): Promise<SentRef> {
	return send(chatJid, { location: { degreesLatitude: loc.latitude, degreesLongitude: loc.longitude, name: loc.name, address: loc.address } })
}

export async function sendPoll(chatJid: string, poll: { question: string; options: string[]; multiSelect?: boolean }): Promise<SentRef> {
	if (poll.options.length < 2) throw new UserError('A poll needs at least 2 options.')
	if (poll.options.length > 12) throw new UserError('A poll can have at most 12 options.')
	return send(chatJid, { poll: { name: poll.question, values: poll.options, selectableCount: poll.multiSelect ? poll.options.length : 1 } })
}

export async function sendContactCard(chatJid: string, contact: { name: string; phone: string }): Promise<SentRef> {
	const digits = contact.phone.replace(/\D/g, '')
	if (!digits) throw new UserError('Contact phone number is invalid.')
	const vcard = ['BEGIN:VCARD', 'VERSION:3.0', `FN:${contact.name}`, `TEL;type=CELL;type=VOICE;waid=${digits}:+${digits}`, 'END:VCARD'].join('\n')
	return send(chatJid, { contacts: { displayName: contact.name, contacts: [{ displayName: contact.name, vcard }] } })
}

/** emoji '' removes the reaction */
export async function react(chatJid: string, messageId: string, emoji: string): Promise<void> {
	const { key } = keyFor(chatJid, messageId)
	await send(chatJid, { react: { text: emoji, key } })
}

export async function editMessage(chatJid: string, messageId: string, newText: string): Promise<void> {
	const { key, row } = keyFor(chatJid, messageId)
	if (!key.fromMe && !row?.from_me) throw new UserError('You can only edit your own messages.')
	if (row && row.type !== 'text') throw new UserError('Only text messages can be edited.')
	await send(chatJid, { text: newText, edit: { ...key, fromMe: true } })
}

export async function deleteMessage(chatJid: string, messageId: string, forEveryone = true): Promise<void> {
	const { key, row } = keyFor(chatJid, messageId)
	if (forEveryone) {
		await acquireSendSlot()
		const sock = wa.sock
		await guard(() => sock.sendMessage(chatJid, { delete: key }))
		db().query('UPDATE messages SET deleted = 1 WHERE chat_jid = ? AND id = ?').run(chatJid, messageId)
		return
	}
	const sock = wa.sock
	const ts = row?.timestamp ?? Math.floor(Date.now() / 1000)
	await guard(() => sock.chatModify({ deleteForMe: { deleteMedia: true, key, timestamp: ts } }, chatJid))
	db().query('DELETE FROM messages WHERE chat_jid = ? AND id = ?').run(chatJid, messageId)
}

/** Mark unread incoming messages in chat as read. Returns number of messages marked. */
export async function markRead(chatJid: string): Promise<number> {
	const rows = db()
		.query('SELECT * FROM messages WHERE chat_jid = ? AND from_me = 0 ORDER BY timestamp DESC LIMIT 50')
		.all(chatJid) as MessageRow[]
	const sock = wa.sock
	if (rows.length) {
		const keys = rows.map(r => {
			const raw = getRawMessage(chatJid, r.id)
			return raw?.key ?? keyFromRow(r)
		})
		await guard(() => sock.readMessages(keys))
	}
	db().query('UPDATE chats SET unread_count = 0, updated_at = ? WHERE jid = ?').run(nowMs(), chatJid)
	return rows.length
}

export async function setPresence(chatJid: string, state: 'composing' | 'recording' | 'paused' | 'available' | 'unavailable'): Promise<void> {
	const sock = wa.sock
	await guard(() => sock.sendPresenceUpdate(state as WAPresence, chatJid))
}

// ---------- media / history ----------

export async function downloadMedia(chatJid: string, messageId: string): Promise<{ path: string; mimetype: string | null; size: number }> {
	const row = getMessageRow(chatJid, messageId)
	if (row?.media_path && existsSync(row.media_path)) {
		return { path: row.media_path, mimetype: row.media_mimetype, size: Bun.file(row.media_path).size }
	}
	const raw = getRawMessage(chatJid, messageId)
	if (!raw) throw new UserError("This message isn't stored with raw data, so its media can't be downloaded.")
	const sock = wa.sock
	const buf = await guard(() => downloadMediaMessage(raw, 'buffer', {}, { logger: baileysLogger as never, reuploadRequest: sock.updateMediaMessage }))
	const mimetype = row?.media_mimetype ?? null
	const dir = join(paths().media, safeId(chatJid))
	const path = join(dir, `${safeId(messageId)}.${extFromMime(mimetype)}`)
	await Bun.write(path, buf)
	db().query('UPDATE messages SET media_path = ? WHERE chat_jid = ? AND id = ?').run(path, chatJid, messageId)
	return { path, mimetype, size: buf.length }
}

export async function fetchHistory(chatJid: string, count: number): Promise<{ requested: number; before_timestamp: number | null }> {
	const rows = db()
		.query('SELECT id, timestamp FROM messages WHERE chat_jid = ? AND raw IS NOT NULL ORDER BY timestamp ASC LIMIT 1')
		.all(chatJid) as { id: string; timestamp: number }[]
	const oldest = rows[0]
	if (!oldest) throw new UserError('No stored messages in this chat to anchor a history request. Wait for a message or history sync first.')
	const raw = getRawMessage(chatJid, oldest.id)
	if (!raw?.key) throw new UserError('The oldest stored message has no raw data, so history cannot be requested.')
	const sock = wa.sock
	await guard(() => sock.fetchMessageHistory(count, raw.key, oldest.timestamp))
	return { requested: count, before_timestamp: oldest.timestamp }
}

// ---------- groups ----------

function groupRow(jid: string): GroupRow {
	const row = db().query('SELECT * FROM groups WHERE jid = ?').get(jid) as GroupRow | null
	if (!row) throw new UserError('Group not found.')
	return row
}

export async function groupCreate(subject: string, participantJids: string[]): Promise<GroupRow> {
	const sock = wa.sock
	const meta = await guard(() => sock.groupCreate(subject, participantJids))
	upsertGroupMetadata(meta)
	return groupRow(meta.id)
}

export async function groupParticipants(
	groupJid: string,
	jids: string[],
	action: 'add' | 'remove' | 'promote' | 'demote'
): Promise<{ jid: string; status: string }[]> {
	const sock = wa.sock
	const res = await guard(() => sock.groupParticipantsUpdate(groupJid, jids, action))
	await refreshGroup(groupJid).catch(e => log.warn({ err: e }, 'refreshGroup failed'))
	return res.map(r => ({ jid: r.jid ?? '', status: r.status }))
}

export async function groupUpdate(groupJid: string, changes: { subject?: string; description?: string; announce?: boolean; restrict?: boolean }): Promise<GroupRow> {
	const sock = wa.sock
	await guard(async () => {
		if (changes.subject !== undefined) await sock.groupUpdateSubject(groupJid, changes.subject)
		if (changes.description !== undefined) await sock.groupUpdateDescription(groupJid, changes.description)
		if (changes.announce !== undefined) await sock.groupSettingUpdate(groupJid, changes.announce ? 'announcement' : 'not_announcement')
		if (changes.restrict !== undefined) await sock.groupSettingUpdate(groupJid, changes.restrict ? 'locked' : 'unlocked')
	})
	return refreshGroup(groupJid)
}

export async function groupInviteLink(groupJid: string, revoke?: boolean): Promise<string> {
	const sock = wa.sock
	const code = await guard(() => (revoke ? sock.groupRevokeInvite(groupJid) : sock.groupInviteCode(groupJid)))
	if (!code) throw new UserError('WhatsApp did not return an invite code (are you an admin?).')
	return `https://chat.whatsapp.com/${code}`
}

export async function groupLeave(groupJid: string): Promise<void> {
	const sock = wa.sock
	await guard(() => sock.groupLeave(groupJid))
}

/** Fetch fresh metadata from WhatsApp and store it. */
export async function refreshGroup(groupJid: string): Promise<GroupRow> {
	const sock = wa.sock
	const meta = await guard(() => sock.groupMetadata(groupJid))
	upsertGroupMetadata(meta)
	return groupRow(meta.id ?? groupJid)
}

/** Fetch all participating groups and store them. Returns count. */
export async function refreshAllGroups(): Promise<number> {
	const sock = wa.sock
	const all = await guard(() => sock.groupFetchAllParticipating())
	let n = 0
	for (const meta of Object.values(all) as GroupMetadata[]) {
		upsertGroupMetadata(meta)
		n++
	}
	return n
}

// ---------- contacts ----------

export async function checkNumbers(phones: string[]): Promise<{ phone: string; exists: boolean; jid: string | null }[]> {
	const sock = wa.sock
	const digits = phones.map(p => p.replace(/\D/g, ''))
	const res = (await guard(() => sock.onWhatsApp(...digits.map(d => `${d}@s.whatsapp.net`)))) ?? []
	return digits.map(d => {
		const hit = res.find(r => r.jid.split('@')[0]!.split(':')[0] === d)
		return { phone: d, exists: !!hit?.exists, jid: hit?.exists ? hit.jid : null }
	})
}

export async function getProfile(jid: string): Promise<{ jid: string; status: string | null; picture_url: string | null; business: Record<string, unknown> | null }> {
	const sock = wa.sock
	const picture_url = await sock.profilePictureUrl(jid, 'image').then(
		u => u ?? null,
		() => null
	)
	let status: string | null = null
	try {
		const st = (await sock.fetchStatus(jid))?.[0] as { status?: { status?: string | null } | string | null } | undefined
		const s = st?.status
		status = (typeof s === 'string' ? s : s?.status) ?? null
	} catch (e) {
		log.debug({ err: e }, 'fetchStatus failed')
	}
	let business: Record<string, unknown> | null = null
	try {
		const b = await sock.getBusinessProfile(jid)
		business = b ? (b as unknown as Record<string, unknown>) : null
	} catch {
		business = null
	}
	return { jid, status, picture_url, business }
}

export async function setBlocked(jid: string, blocked: boolean): Promise<void> {
	const sock = wa.sock
	await guard(() => sock.updateBlockStatus(jid, blocked ? 'block' : 'unblock'))
}
