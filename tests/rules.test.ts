import { beforeAll, expect, mock, test } from 'bun:test'

mock.module('../src/resolve/index.ts', () => ({
	describePerson: (jid: string | null) => ({ name: jid ?? 'Unknown', number: null, id: jid ?? '' }),
	describeChat: (jid: string) => ({ name: jid, type: jid.endsWith('@g.us') ? 'group' : 'dm', id: jid }),
	toMessageView: (r: { id: string; text: string | null; chat_jid: string }) => ({ id: r.id, text: r.text, chat: { id: r.chat_jid } }),
	formatTime: () => 'now'
}))

const { openDb, db } = await import('../src/db/index.ts')
openDb(':memory:')
const { bus } = await import('../src/events.ts')
const wh = await import('../src/webhooks/index.ts')
const rules = await import('../src/rules/index.ts')
import type { MessageRow } from '../src/types.ts'

let hookId = 0
beforeAll(() => {
	hookId = wh.createWebhook({ name: 'rh', url: 'http://127.0.0.1:1/x' }).id // worker not started: rows stay pending
	rules.startRules()
})

let n = 0
function msg(over: Partial<MessageRow> = {}): MessageRow {
	const m = {
		id: 'M' + ++n, chat_jid: '1@g.us', sender_jid: '111@s.whatsapp.net', sender_phone: '111', sender_name: 'A', from_me: 0, timestamp: 1, type: 'text',
		text: 'hello', quoted_id: null, quoted_sender_jid: null, quoted_text: null, mentions: '[]', media_mimetype: null, media_size: null, media_filename: null,
		media_path: null, edited: 0, deleted: 0, raw: null, created_at: 1, ...over
	} as MessageRow
	db().query('INSERT INTO messages (id, chat_jid, sender_jid, sender_phone, from_me, timestamp, type, text, mentions, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
		.run(m.id, m.chat_jid, m.sender_jid, m.sender_phone, m.from_me, m.timestamp, m.type, m.text, m.mentions, m.created_at)
	return m
}
const count = () => (db().query("SELECT COUNT(*) c FROM webhook_deliveries WHERE event = 'rule.matched'").get() as { c: number }).c
function expectDelta(d: number, fn: () => void) {
	const before = count()
	fn()
	expect(count() - before).toBe(d)
}

test('validation and CRUD', () => {
	expect(() => rules.createRule({ name: 'x', trigger: 'keyword', config: {}, webhook: 'rh' })).toThrow()
	expect(() => rules.createRule({ name: 'x', trigger: 'sender', config: {}, webhook: 'rh' })).toThrow()
	expect(() => rules.createRule({ name: 'x', trigger: 'any_message', config: {}, webhook: 'nope' })).toThrow()
	const r = rules.createRule({ name: 'tmp', trigger: 'any_message', config: { chats: ['1@g.us'] }, webhook: hookId })
	expect(r.chats[0]!.id).toBe('1@g.us')
	expect(() => rules.createRule({ name: 'TMP', trigger: 'any_message', config: {}, webhook: hookId })).toThrow()
	expect(rules.updateRule('tmp', { enabled: false }).enabled).toBe(false)
	expect(rules.deleteRule('tmp')).toBe(true)
	expect(rules.listRules().length).toBe(0)
})

test('keyword rule with filters, dedupe, from_me', () => {
	rules.createRule({ name: 'kw', trigger: 'keyword', config: { keywords: ['urgent'], groups_only: true }, webhook: 'rh' })
	expectDelta(1, () => bus.emit('message.received', msg({ text: 'This is URGENT!' })))
	expectDelta(0, () => bus.emit('message.received', msg({ text: 'urgently' })))
	expectDelta(0, () => bus.emit('message.received', msg({ text: 'urgent', chat_jid: '5@s.whatsapp.net' })))
	expectDelta(0, () => bus.emit('message.received', msg({ text: 'urgent', from_me: 1 })))
	const m = msg({ text: 'urgent' })
	expectDelta(1, () => {
		bus.emit('message.received', m)
		bus.emit('message.received', m)
	})
	rules.deleteRule('kw')
})

test('sender rule matches by jid or phone digits', () => {
	rules.createRule({ name: 'snd', trigger: 'sender', config: { senders: ['999@s.whatsapp.net'] }, webhook: 'rh' })
	expectDelta(1, () => bus.emit('message.received', msg({ sender_jid: '999@s.whatsapp.net', sender_phone: '999' })))
	expectDelta(1, () => bus.emit('message.received', msg({ sender_jid: '77@lid', sender_phone: '999' })))
	expectDelta(0, () => bus.emit('message.received', msg({ sender_jid: '12@lid', sender_phone: null })))
	rules.deleteRule('snd')
})

test('mention and reply rules fire on matching kind only', () => {
	rules.createRule({ name: 'men', trigger: 'mention', config: {}, webhook: 'rh' })
	const m = msg()
	const ev = (kind: 'mention' | 'reply') => ({ id: 1, chat_jid: m.chat_jid, message_id: m.id, sender_jid: m.sender_jid, kind, timestamp: 1, read: 0 })
	expectDelta(0, () => bus.emit('mention', ev('reply')))
	expectDelta(1, () => bus.emit('mention', ev('mention')))
	expectDelta(0, () => bus.emit('mention', ev('mention')))
	// any_message ignores events other than message.received
	rules.createRule({ name: 'any', trigger: 'any_message', config: { dms_only: true }, webhook: 'rh' })
	expectDelta(0, () => bus.emit('message.received', msg()))
	expectDelta(1, () => bus.emit('message.received', msg({ chat_jid: '5@s.whatsapp.net' })))
})
