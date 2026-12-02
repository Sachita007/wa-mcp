import { beforeEach, describe, expect, test } from 'bun:test'
import type { GroupMetadata, WAMessage } from 'baileys'
import { closeDb, db, openDb } from '../src/db/index.ts'
import { bus } from '../src/events.ts'
import { setInternal, setSetting } from '../src/settings.ts'
import type { MentionRow, MessageRow } from '../src/types.ts'
import { getMessageRow, getRawMessage, recordLidMapping, storeMessages, upsertGroupMetadata } from '../src/wa/store.ts'

const ME = '919000000001@s.whatsapp.net'
const ME_LID = '555000111@lid'
const ALICE = '919111111111@s.whatsapp.net'
const GROUP = '120363000000000001@g.us'

let n = 0
const text = (body: string, o: { chat?: string; from?: string; fromMe?: boolean; ctx?: Record<string, unknown>; ts?: number; id?: string } = {}): WAMessage => {
	const chat = o.chat ?? ALICE
	const message = o.ctx ? { extendedTextMessage: { text: body, contextInfo: o.ctx } } : { conversation: body }
	return {
		key: { remoteJid: chat, id: o.id ?? `M${++n}`, fromMe: o.fromMe ?? false, participant: chat.endsWith('@g.us') ? (o.from ?? ALICE) : undefined },
		message,
		messageTimestamp: o.ts ?? 1_700_000_000 + n,
		pushName: 'Alice'
	} as WAMessage
}

beforeEach(() => {
	closeDb()
	openDb(':memory:')
	setInternal('me', { jid: ME, lid: ME_LID, phone: '919000000001', name: 'Me' })
})

describe('storeMessages', () => {
	test('stores text, FTS searchable, duplicates ignored, chat + contact upserted', () => {
		const m = text('hello wonderful world')
		const rows = storeMessages([m], { source: 'history' })
		expect(rows).toHaveLength(1)
		expect(rows[0]!.type).toBe('text')
		expect(rows[0]!.sender_phone).toBe('919111111111')
		const hit = db().query('SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?').all('wonderful')
		expect(hit).toHaveLength(1)
		expect(storeMessages([m], { source: 'history' })).toHaveLength(0)
		expect((db().query('SELECT COUNT(*) c FROM messages').get() as { c: number }).c).toBe(1)
		const chat = db().query('SELECT * FROM chats WHERE jid = ?').get(ALICE) as { type: string; last_message_at: number }
		expect(chat.type).toBe('dm')
		expect(chat.last_message_at).toBe(Number(m.messageTimestamp))
		const c = db().query('SELECT push_name FROM contacts WHERE jid = ?').get(ALICE) as { push_name: string }
		expect(c.push_name).toBe('Alice')
		expect(getRawMessage(ALICE, m.key.id!)?.message?.conversation).toBe('hello wonderful world')
		expect(getMessageRow(ALICE, m.key.id!)?.text).toBe('hello wonderful world')
	})

	test('live messages emit message.received', () => {
		const got: MessageRow[] = []
		const off = bus.on('message.received', r => got.push(r))
		storeMessages([text('ping')], { source: 'live' })
		storeMessages([text('old')], { source: 'history' })
		off()
		expect(got.map(r => r.text)).toEqual(['ping'])
	})

	test('mention of me creates a mention row and event', () => {
		const events: MentionRow[] = []
		const off = bus.on('mention', r => events.push(r))
		const m = text('hey @me look', { chat: GROUP, ctx: { mentionedJid: [ME_LID] } })
		storeMessages([m], { source: 'live' })
		off()
		const rows = db().query('SELECT kind, read FROM mentions WHERE message_id = ?').all(m.key.id!) as { kind: string; read: number }[]
		expect(rows).toEqual([{ kind: 'mention', read: 0 }])
		expect(events).toHaveLength(1)
		expect((db().query('SELECT type FROM chats WHERE jid = ?').get(GROUP) as { type: string }).type).toBe('group')
	})

	test('reply to me creates a reply row; own messages never do', () => {
		const r = text('sure', { chat: GROUP, ctx: { stanzaId: 'Q1', participant: ME, quotedMessage: { conversation: 'original' } } })
		const own = text('self reply', { chat: GROUP, fromMe: true, ctx: { participant: ME, mentionedJid: [ME] } })
		storeMessages([r, own], { source: 'live' })
		const rows = db().query('SELECT message_id, kind FROM mentions').all() as { message_id: string; kind: string }[]
		expect(rows).toEqual([{ message_id: r.key.id!, kind: 'reply' }])
		const stored = getMessageRow(GROUP, r.key.id!)!
		expect(stored.quoted_text).toBe('original')
		expect(stored.quoted_id).toBe('Q1')
	})

	test('keyword mention', () => {
		setSetting('mention_keywords', ['sachita'])
		storeMessages([text('thanks Sachita!'), text('sachitaxyz nope', { chat: GROUP })], { source: 'live' })
		const rows = db().query('SELECT kind FROM mentions').all() as { kind: string }[]
		expect(rows).toEqual([{ kind: 'keyword' }])
	})

	test('reaction is stored in reactions table, not messages; removal deletes', () => {
		const target = text('react to me')
		storeMessages([target], { source: 'history' })
		const reaction = (emoji: string, ts: number) =>
			({
				key: { remoteJid: ALICE, id: `R${++n}`, fromMe: false },
				message: { reactionMessage: { key: { remoteJid: ALICE, id: target.key.id }, text: emoji, senderTimestampMs: ts * 1000 } },
				messageTimestamp: ts
			}) as WAMessage
		storeMessages([reaction('👍', 1_700_001_000)], { source: 'live' })
		expect(db().query('SELECT emoji, reactor_jid FROM reactions WHERE message_id = ?').all(target.key.id!)).toEqual([{ emoji: '👍', reactor_jid: ALICE }])
		expect((db().query('SELECT COUNT(*) c FROM messages').get() as { c: number }).c).toBe(1)
		storeMessages([reaction('', 1_700_001_010)], { source: 'live' })
		expect(db().query('SELECT * FROM reactions').all()).toHaveLength(0)
	})

	test('edit updates text and FTS; revoke marks deleted', () => {
		const orig = text('first draft')
		storeMessages([orig], { source: 'live' })
		const edit = {
			key: { remoteJid: ALICE, id: `E${++n}`, fromMe: false },
			message: { protocolMessage: { type: 14, key: { remoteJid: ALICE, id: orig.key.id }, editedMessage: { conversation: 'final draft' } } },
			messageTimestamp: 1_700_002_000
		} as unknown as WAMessage
		storeMessages([edit], { source: 'live' })
		const row = getMessageRow(ALICE, orig.key.id!)!
		expect(row.text).toBe('final draft')
		expect(row.edited).toBe(1)
		expect(db().query('SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?').all('final')).toHaveLength(1)
		expect(db().query('SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?').all('first')).toHaveLength(0)
		const revoke = {
			key: { remoteJid: ALICE, id: `V${++n}`, fromMe: false },
			message: { protocolMessage: { type: 0, key: { remoteJid: ALICE, id: orig.key.id } } },
			messageTimestamp: 1_700_002_100
		} as unknown as WAMessage
		storeMessages([revoke], { source: 'live' })
		expect(getMessageRow(ALICE, orig.key.id!)!.deleted).toBe(1)
	})

	test('media, location, poll and wrapped messages are typed', () => {
		const mk = (message: object) => ({ key: { remoteJid: ALICE, id: `T${++n}`, fromMe: false }, message, messageTimestamp: 1_700_003_000 + n }) as WAMessage
		const msgs = [
			mk({ imageMessage: { caption: 'sunset', mimetype: 'image/jpeg', fileLength: 1234 } }),
			mk({ audioMessage: { ptt: true, mimetype: 'audio/ogg' } }),
			mk({ locationMessage: { degreesLatitude: 1.5, degreesLongitude: 2.5, name: 'Cafe' } }),
			mk({ pollCreationMessageV3: { name: 'Lunch?' } }),
			mk({ ephemeralMessage: { message: { conversation: 'vanishing' } } }),
			mk({ senderKeyDistributionMessage: {} })
		]
		const rows = storeMessages(msgs, { source: 'history' })
		expect(rows.map(r => r.type)).toEqual(['image', 'voice', 'location', 'poll', 'text'])
		expect(rows[0]).toMatchObject({ text: 'sunset', media_mimetype: 'image/jpeg', media_size: 1234 })
		expect(rows[2]!.text).toBe('1.5,2.5 Cafe')
		expect(rows[3]!.text).toBe('Lunch?')
	})
})

describe('LID handling', () => {
	test('PN preferred via participantAlt; mapping recorded and contacts merged', () => {
		const LID = '777888@lid'
		storeMessages([{ key: { remoteJid: GROUP, id: 'L1', fromMe: false, participant: LID, participantAlt: ALICE }, message: { conversation: 'hi' }, messageTimestamp: 1_700_004_000, pushName: 'Alice' } as WAMessage], { source: 'history' })
		const row = getMessageRow(GROUP, 'L1')!
		expect(row.sender_jid).toBe(ALICE)
		expect(row.sender_phone).toBe('919111111111')
		expect((db().query('SELECT pn_jid FROM lid_map WHERE lid = ?').get(LID) as { pn_jid: string }).pn_jid).toBe(ALICE)
	})

	test('recordLidMapping migrates an existing LID contact and re-keys messages', () => {
		const LID = '999000@lid'
		storeMessages([{ key: { remoteJid: LID, id: 'L2', fromMe: false }, message: { conversation: 'from lid' }, messageTimestamp: 1_700_005_000, pushName: 'Bob' } as WAMessage], { source: 'history' })
		expect(getMessageRow(LID, 'L2')!.sender_jid).toBe(LID)
		recordLidMapping(LID, '919222222222@s.whatsapp.net')
		const c = db().query('SELECT jid, lid, phone, push_name FROM contacts').all()
		expect(c).toEqual([{ jid: '919222222222@s.whatsapp.net', lid: LID, phone: '919222222222', push_name: 'Bob' }])
		const row = getMessageRow('919222222222@s.whatsapp.net', 'L2')!
		expect(row.chat_jid).toBe('919222222222@s.whatsapp.net')
		expect(row.sender_phone).toBe('919222222222')
	})
})

describe('upsertGroupMetadata', () => {
	test('stores group, participants and chat name', () => {
		const meta = {
			id: GROUP,
			subject: 'Family',
			desc: 'chat',
			owner: ALICE,
			creation: 1_600_000_000,
			announce: true,
			participants: [
				{ id: ALICE, admin: 'superadmin' },
				{ id: '123@lid', phoneNumber: '919333333333@s.whatsapp.net', admin: null },
				{ id: ME, isAdmin: true }
			]
		} as unknown as GroupMetadata
		upsertGroupMetadata(meta)
		const g = db().query('SELECT subject, size, announce, owner_jid FROM groups WHERE jid = ?').get(GROUP)
		expect(g).toEqual({ subject: 'Family', size: 3, announce: 1, owner_jid: ALICE })
		const ps = db().query('SELECT participant_jid, phone, admin FROM group_participants WHERE group_jid = ? ORDER BY participant_jid').all(GROUP)
		expect(ps).toEqual([
			{ participant_jid: '919000000001@s.whatsapp.net', phone: '919000000001', admin: 'admin' },
			{ participant_jid: ALICE, phone: '919111111111', admin: 'superadmin' },
			{ participant_jid: '919333333333@s.whatsapp.net', phone: '919333333333', admin: null }
		])
		expect((db().query('SELECT name, type FROM chats WHERE jid = ?').get(GROUP) as { name: string; type: string })).toEqual({ name: 'Family', type: 'group' })
		// replace semantics
		upsertGroupMetadata({ ...meta, subject: 'Family 2', participants: [{ id: ALICE }] } as unknown as GroupMetadata)
		expect(db().query('SELECT * FROM group_participants WHERE group_jid = ?').all(GROUP)).toHaveLength(1)
	})
})
