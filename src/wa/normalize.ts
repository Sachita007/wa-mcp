/**
 * WAMessage -> MessageRow conversion, message-type detection and text extraction.
 * Pure (apart from read-only lid_map lookups); persistence lives in store.ts.
 */
import {
	getContentType,
	isLidUser,
	isPnUser,
	jidNormalizedUser,
	normalizeMessageContent,
	proto,
	toNumber,
	type WAMessage,
	type WAMessageContent,
	type WAMessageKey
} from 'baileys'
import { db, nowSec } from '../db/index.ts'
import { getInternal } from '../settings.ts'
import type { ChatType, MessageRow, MessageType } from '../types.ts'

export interface MeInfo {
	jid: string
	lid: string | null
	phone: string | null
	name: string | null
}

/** My identity as persisted by the client on connect (`setInternal('me', ...)`). */
export function getMe(): MeInfo | null {
	return getInternal<MeInfo | null>('me', null)
}

// ---------- JID helpers ----------

/** Strip device suffix, map c.us -> s.whatsapp.net. Returns null when the jid is empty/undecodable. */
export function normJid(jid: string | null | undefined): string | null {
	if (!jid) return null
	const n = jidNormalizedUser(jid)
	return n || null
}

export function lookupPnForLid(lid: string): string | null {
	const r = db().query('SELECT pn_jid FROM lid_map WHERE lid = ?').get(lid) as { pn_jid: string } | null
	return r?.pn_jid ?? null
}

export function lookupLidForPn(pn: string): string | null {
	const r = db().query('SELECT lid FROM lid_map WHERE pn_jid = ?').get(pn) as { lid: string } | null
	return r?.lid ?? null
}

/** Digits of a PN jid, null for anything else (LID, group, ...). */
export function phoneFromJid(jid: string | null | undefined): string | null {
	if (!jid || !isPnUser(jid)) return null
	const user = jid.split('@')[0]!.split(':')[0]!
	return /^\d+$/.test(user) ? user : null
}

/** Canonical person jid: PN when known (via `alt` or lid_map), else the LID. */
export function canonicalPerson(jid: string | null | undefined, alt?: string | null): string | null {
	const n = normJid(jid)
	if (!n) return null
	if (isLidUser(n)) {
		const a = normJid(alt)
		if (a && isPnUser(a)) return a
		return lookupPnForLid(n) ?? n
	}
	return n
}

/** Canonical chat jid. Groups/broadcast/newsletter are untouched; DMs prefer the PN jid. */
export function canonicalChatJid(jid: string | null | undefined, alt?: string | null): string | null {
	return canonicalPerson(jid, alt)
}

export function chatTypeFromJid(jid: string): ChatType {
	if (jid === 'status@broadcast') return 'status'
	if (jid.endsWith('@g.us')) return 'group'
	if (jid.endsWith('@newsletter')) return 'newsletter'
	if (jid.endsWith('@broadcast')) return 'broadcast'
	return 'dm'
}

/** Chat jid (canonical) a WAMessage belongs to. */
export function chatJidOf(msg: { key: WAMessageKey }): string | null {
	return canonicalChatJid(msg.key.remoteJid, msg.key.remoteJidAlt)
}

/** Set of bare jids that identify me (PN, LID, phone-derived PN). */
export function myJidSet(me: MeInfo | null): Set<string> {
	const s = new Set<string>()
	if (!me) return s
	for (const j of [me.jid, me.lid, me.phone ? `${me.phone}@s.whatsapp.net` : null]) {
		const n = normJid(j)
		if (n) s.add(n)
	}
	return s
}

// ---------- content inspection ----------

interface Inner {
	text?: string | null
	caption?: string | null
	mimetype?: string | null
	fileLength?: number | { toNumber(): number } | null
	fileName?: string | null
	ptt?: boolean | null
	contextInfo?: proto.IContextInfo | null
	degreesLatitude?: number | null
	degreesLongitude?: number | null
	name?: string | null
	address?: string | null
	displayName?: string | null
	contacts?: { displayName?: string | null }[] | null
	selectedDisplayText?: string | null
	title?: string | null
}

/** Message keys that never become a stored message row. */
const IGNORED_KEYS = new Set<string>([
	'protocolMessage',
	'reactionMessage',
	'encReactionMessage',
	'pollUpdateMessage',
	'keepInChatMessage',
	'pinInChatMessage',
	'encEventResponseMessage',
	'senderKeyDistributionMessage',
	'messageContextInfo',
	'botInvokeMessage'
])

function unwrap(content: WAMessageContent | null | undefined): WAMessageContent | undefined {
	return normalizeMessageContent(content) ?? undefined
}

function innerOf(content: WAMessageContent, ct: string): Inner | null {
	const v = (content as Record<string, unknown>)[ct]
	return v && typeof v === 'object' ? (v as Inner) : null
}

/** Content type key (e.g. 'imageMessage') of the unwrapped message, or undefined. */
export function contentTypeOf(content: WAMessageContent | null | undefined): string | undefined {
	const c = unwrap(content)
	return c ? getContentType(c) : undefined
}

export function getMessageType(content: WAMessageContent | null | undefined): MessageType {
	const c = unwrap(content)
	if (!c) return 'other'
	const ct = getContentType(c)
	if (!ct) return 'other'
	switch (ct) {
		case 'conversation':
		case 'extendedTextMessage':
			return 'text'
		case 'imageMessage':
			return 'image'
		case 'videoMessage':
		case 'ptvMessage':
			return 'video'
		case 'audioMessage':
			return innerOf(c, ct)?.ptt ? 'voice' : 'audio'
		case 'documentMessage':
			return 'document'
		case 'stickerMessage':
			return 'sticker'
		case 'locationMessage':
		case 'liveLocationMessage':
			return 'location'
		case 'contactMessage':
		case 'contactsArrayMessage':
			return 'contact'
		case 'reactionMessage':
			return 'reaction'
		case 'protocolMessage':
			return 'system'
		default:
			return ct.startsWith('pollCreationMessage') ? 'poll' : 'other'
	}
}

/** Human text of a message: body, caption, poll question, "lat,lng name", contact name(s). */
export function extractText(content: WAMessageContent | null | undefined): string | null {
	const c = unwrap(content)
	if (!c) return null
	const ct = getContentType(c)
	if (!ct) return null
	if (ct === 'conversation') return c.conversation || null
	const i = innerOf(c, ct)
	if (!i) return null
	let t: string | null | undefined
	switch (ct) {
		case 'extendedTextMessage':
			t = i.text
			break
		case 'imageMessage':
		case 'videoMessage':
		case 'documentMessage':
			t = i.caption
			break
		case 'locationMessage':
		case 'liveLocationMessage': {
			const coords = `${i.degreesLatitude ?? ''},${i.degreesLongitude ?? ''}`
			const label = [i.name, i.address].filter(Boolean).join(', ')
			t = label ? `${coords} ${label}` : coords
			break
		}
		case 'contactMessage':
			t = i.displayName
			break
		case 'contactsArrayMessage':
			t = i.displayName || (i.contacts ?? []).map(x => x.displayName).filter(Boolean).join(', ')
			break
		case 'buttonsResponseMessage':
		case 'templateButtonReplyMessage':
			t = i.selectedDisplayText
			break
		case 'listResponseMessage':
			t = i.title
			break
		case 'protocolMessage': {
			const pm = c.protocolMessage
			t = pm?.editedMessage ? extractText(pm.editedMessage) : null
			break
		}
		default:
			t = ct.startsWith('pollCreationMessage') ? i.name : (i.text ?? i.caption)
	}
	return t ? t : null
}

function contextInfoOf(content: WAMessageContent): proto.IContextInfo | null {
	const ct = getContentType(content)
	if (!ct || ct === 'conversation') return null
	return innerOf(content, ct)?.contextInfo ?? null
}

// ---------- classification ----------

export type MessageAction =
	| { kind: 'message' }
	| { kind: 'reaction'; targetId: string; emoji: string; timestampMs: number }
	| { kind: 'edit'; targetId: string; content: WAMessageContent; timestampMs: number }
	| { kind: 'revoke'; targetId: string }
	| { kind: 'ignore' }

/** Decide whether a WAMessage is a plain message, a reaction, an edit, a revoke, or noise. */
export function classifyMessage(msg: WAMessage): MessageAction {
	const c = unwrap(msg.message)
	if (!c) return { kind: 'ignore' }
	const ct = getContentType(c)
	if (!ct) return { kind: 'ignore' }
	if (ct === 'reactionMessage') {
		const r = c.reactionMessage
		const targetId = r?.key?.id
		if (!targetId) return { kind: 'ignore' }
		return { kind: 'reaction', targetId, emoji: r?.text ?? '', timestampMs: toNumber(r?.senderTimestampMs) || toNumber(msg.messageTimestamp) * 1000 }
	}
	if (ct === 'protocolMessage') {
		const pm = c.protocolMessage
		const targetId = pm?.key?.id
		if (!pm || !targetId) return { kind: 'ignore' }
		if (pm.type === proto.Message.ProtocolMessage.Type.REVOKE) return { kind: 'revoke', targetId }
		if (pm.type === proto.Message.ProtocolMessage.Type.MESSAGE_EDIT && pm.editedMessage) {
			return { kind: 'edit', targetId, content: pm.editedMessage, timestampMs: toNumber(pm.timestampMs) || toNumber(msg.messageTimestamp) * 1000 }
		}
		return { kind: 'ignore' }
	}
	if (IGNORED_KEYS.has(ct)) return { kind: 'ignore' }
	return { kind: 'message' }
}

// ---------- normalization ----------

export interface SenderInfo {
	jid: string | null
	phone: string | null
}

/** Who sent the message (PN preferred). From-me messages resolve to my jid. */
export function senderOf(msg: WAMessage, me: MeInfo | null): SenderInfo {
	const key = msg.key
	let jid: string | null
	if (key.fromMe) {
		jid = normJid(me?.jid) ?? canonicalPerson(key.participant, key.participantAlt)
	} else if (key.participant) {
		jid = canonicalPerson(key.participant, key.participantAlt)
	} else {
		// DM / newsletter: the chat itself is the sender
		jid = canonicalChatJid(key.remoteJid, key.remoteJidAlt)
	}
	return { jid, phone: phoneFromJid(jid) }
}

export type NormalizedMessage = Omit<MessageRow, 'rowid' | 'created_at'>

/**
 * Convert a WAMessage to a MessageRow (without rowid/created_at). Returns null for messages that
 * are not stored as rows: protocol messages (edits/revokes), reactions, poll votes, empty/key-distribution-only.
 * `raw` is always null here; the store fills it according to settings.
 */
export function normalizeMessage(msg: WAMessage, me: MeInfo | null): NormalizedMessage | null {
	const id = msg.key?.id
	const chat = chatJidOf(msg)
	if (!id || !chat) return null
	if (classifyMessage(msg).kind !== 'message') return null
	const content = unwrap(msg.message)!
	const ct = getContentType(content)!
	const inner = innerOf(content, ct)
	const ctx = contextInfoOf(content)
	const sender = senderOf(msg, me)

	let quotedText: string | null = null
	if (ctx?.quotedMessage) quotedText = extractText(ctx.quotedMessage)

	const size = inner?.fileLength != null ? toNumber(inner.fileLength as Parameters<typeof toNumber>[0]) : null
	const isMedia = ['imageMessage', 'videoMessage', 'audioMessage', 'documentMessage', 'stickerMessage', 'ptvMessage'].includes(ct)
	const fromMe = msg.key.fromMe ? 1 : 0

	return {
		id,
		chat_jid: chat,
		sender_jid: sender.jid,
		sender_phone: sender.phone,
		sender_name: fromMe ? (me?.name ?? null) : (msg.pushName ?? null),
		from_me: fromMe,
		timestamp: toNumber(msg.messageTimestamp) || nowSec(),
		type: getMessageType(content),
		text: extractText(content),
		quoted_id: ctx?.stanzaId ?? null,
		quoted_sender_jid: ctx?.participant ? canonicalPerson(ctx.participant) : null,
		quoted_text: quotedText,
		mentions: JSON.stringify(ctx?.mentionedJid ?? []),
		media_mimetype: isMedia ? (inner?.mimetype ?? null) : null,
		media_size: isMedia && size ? size : null,
		media_filename: isMedia ? (inner?.fileName ?? null) : null,
		media_path: null,
		edited: 0,
		deleted: 0,
		raw: null
	}
}
