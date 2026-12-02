import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { closeDb, db, openDb } from '../src/db/index.ts'
import {
	defaultCountryCode,
	describeChat,
	describePerson,
	deleteAlias,
	formatTranscript,
	listAliases,
	normalizePhone,
	parseTimeInput,
	phoneFromJid,
	requireOne,
	resolve,
	rewriteMentions,
	setAlias,
	setLocalName,
	toMessageView
} from '../src/resolve/index.ts'
import { setInternal, setSetting } from '../src/settings.ts'
import { UserError, type MessageRow } from '../src/types.ts'

const RAHUL = '919876543210@s.whatsapp.net'
const RAHUL2 = '919123456789@s.whatsapp.net'
const PRIYA = '919000000001@s.whatsapp.net'
const PRIYA_LID = '111222333444@lid'
const HIDDEN_LID = '555666777888@lid'
const G1 = '120363000000000001@g.us'
const G2 = '120363000000000002@g.us'

function msg(p: Partial<MessageRow>): MessageRow {
	return {
		id: 'm' + Math.random(), chat_jid: G1, sender_jid: RAHUL, sender_phone: null, sender_name: null, from_me: 0, timestamp: 1000,
		type: 'text', text: null, quoted_id: null, quoted_sender_jid: null, quoted_text: null, mentions: '[]', media_mimetype: null,
		media_size: null, media_filename: null, media_path: null, edited: 0, deleted: 0, raw: null, created_at: 0, ...p
	}
}

beforeAll(() => {
	openDb(':memory:')
	const d = db()
	const c = d.query('INSERT INTO contacts (jid, lid, phone, saved_name, push_name, verified_name, local_name, updated_at) VALUES (?,?,?,?,?,?,?,0)')
	c.run(RAHUL, null, '919876543210', 'Rahul Sharma', 'Rahulji', null, null)
	c.run(RAHUL2, null, '919123456789', 'Rahul Office', null, null, null)
	c.run(PRIYA, PRIYA_LID, '919000000001', null, 'Priya', null, null)
	c.run(PRIYA_LID, PRIYA_LID, null, null, 'Priya P', null, null)
	c.run(HIDDEN_LID, HIDDEN_LID, null, null, 'Mystery', null, null)
	c.run('919000000002@s.whatsapp.net', null, '919000000002', 'José Álvarez', null, null, null)
	d.query('INSERT INTO lid_map (lid, pn_jid, updated_at) VALUES (?,?,0)').run(PRIYA_LID, PRIYA)
	d.query('INSERT INTO groups (jid, subject, updated_at) VALUES (?,?,0)').run(G1, 'Dev Team')
	d.query('INSERT INTO groups (jid, subject, updated_at) VALUES (?,?,0)').run(G2, 'Dev Ops')
	const ch = d.query('INSERT INTO chats (jid, type, name, last_message_at, updated_at) VALUES (?,?,?,?,0)')
	ch.run(G1, 'group', 'Dev Team', 5000)
	ch.run(G2, 'group', 'Dev Ops', 9000)
	ch.run(RAHUL, 'dm', null, 100)
	d.query('INSERT INTO aliases (alias, jid, created_at) VALUES (?,?,0)').run('boss', RAHUL, )
	d.query('INSERT INTO reactions (chat_jid, message_id, reactor_jid, emoji, timestamp) VALUES (?,?,?,?,0)').run(G1, 'r1', RAHUL, '👍')
	setInternal('me', { jid: '14155552671:5@s.whatsapp.net', lid: '999@lid', phone: '14155552671', name: 'Me' })
	setSetting('timezone', 'Asia/Kolkata')
	setSetting('fuzzy_send', false)
})
afterAll(() => closeDb())

describe('phone', () => {
	test('normalizePhone variants', () => {
		expect(normalizePhone('+91 98765 43210')).toBe('919876543210')
		expect(normalizePhone('09876543210', '91')).toBe('919876543210')
		expect(normalizePhone('0091 98765-43210')).toBe('919876543210')
		expect(normalizePhone('+1 (415) 555-2671')).toBe('14155552671')
		expect(normalizePhone('9876543210', '91')).toBe('919876543210')
		expect(normalizePhone('919876543210', '91')).toBe('919876543210')
		expect(normalizePhone('abc123456789')).toBeNull()
		expect(normalizePhone('12345')).toBeNull()
	})
	test('default country code from me', () => {
		expect(defaultCountryCode()).toBe('1')
		setSetting('default_country_code', '91')
		expect(defaultCountryCode()).toBe('91')
		setSetting('default_country_code', null)
	})
	test('phoneFromJid', () => {
		expect(phoneFromJid('919876543210:12@s.whatsapp.net')).toBe('919876543210')
		expect(phoneFromJid(PRIYA_LID)).toBe('919000000001')
		expect(phoneFromJid(HIDDEN_LID)).toBeNull()
	})
})

describe('resolve', () => {
	test('alias, number, exact, partial', () => {
		const a = resolve('BOSS')
		expect(a.status === 'ok' && a.match.matched_by === 'alias' && a.match.jid === RAHUL).toBe(true)
		const n = resolve('+91 91234 56789')
		expect(n.status === 'ok' && n.match.jid === RAHUL2 && n.match.matched_by === 'number').toBe(true)
		const unknown = resolve('+44 7700 900123')
		expect(unknown.status === 'ok' && unknown.match.jid === '447700900123@s.whatsapp.net').toBe(true)
		const e = resolve('rahul sharma')
		expect(e.status === 'ok' && e.match.matched_by === 'exact_name').toBe(true)
		const acc = resolve('jose alvarez')
		expect(acc.status === 'ok' && acc.match.name === 'José Álvarez').toBe(true)
		const p = resolve('sharm')
		expect(p.status === 'ok' && p.match.jid === RAHUL && p.match.matched_by === 'partial_name').toBe(true)
		const typo = resolve('Rahull Sharma')
		expect(typo.status === 'ok' && typo.match.jid === RAHUL).toBe(true)
	})
	test('LID contact mapped to PN', () => {
		const r = resolve('919000000001')
		expect(r.status === 'ok' && r.match.name === 'Priya').toBe(true)
	})
	test('ambiguous Dev sorted by recency', () => {
		const r = resolve('Dev')
		expect(r.status).toBe('ambiguous')
		if (r.status === 'ambiguous') expect(r.candidates.map((c) => c.name)).toEqual(['Dev Ops', 'Dev Team'])
		expect(resolve('Dev', { kinds: ['person'] }).status).toBe('not_found')
	})
	test('requireOne messages', () => {
		expect(() => requireOne('Rahul')).toThrow(/matches 2 contacts: Rahul Sharma \(\+919876543210\), Rahul Office/)
		expect(() => requireOne('zzzz')).toThrow(UserError)
	})
	test('forSend strictness', () => {
		const r = resolve('sharm', { forSend: true })
		expect(r.status).toBe('ambiguous')
		expect(resolve('rahul sharma', { forSend: true }).status).toBe('ok')
		expect(resolve('boss', { forSend: true }).status).toBe('ok')
		setSetting('fuzzy_send', true)
		expect(resolve('sharm', { forSend: true }).status).toBe('ok')
		setSetting('fuzzy_send', false)
	})
})

describe('views', () => {
	test('hidden LID person', () => {
		const p = describePerson('555666777888@lid')
		expect(p.hidden).toBe(true)
		expect(p.number).toBeNull()
		expect(p.name).toBe('Mystery')
		expect(describePerson('777@lid').name).toBe('Unknown (hidden number)')
	})
	test('name priority and me', () => {
		expect(describePerson(RAHUL).name).toBe('Rahul Sharma')
		setLocalName(RAHUL, 'Rahul Boss')
		expect(describePerson(RAHUL).name).toBe('Rahul Boss')
		expect(describePerson('14155552671:5@s.whatsapp.net')).toMatchObject({ name: 'You', is_me: true, number: '+14155552671' })
		expect(describePerson('12025550123@s.whatsapp.net').name).toBe('+12025550123')
		setLocalName(RAHUL, null)
	})
	test('describeChat', () => {
		expect(describeChat(G1)).toMatchObject({ name: 'Dev Team', type: 'group' })
		expect(describeChat(RAHUL)).toMatchObject({ type: 'dm', number: '+919876543210' })
	})
	test('aliases', () => {
		setAlias('devs', G1)
		expect(() => setAlias('a@b', G1)).toThrow(UserError)
		const l = listAliases()
		expect(l.find((x) => x.alias === 'devs')?.kind).toBe('group')
		expect(deleteAlias('DEVS')).toBe(true)
		expect(deleteAlias('devs')).toBe(false)
	})
	test('rewriteMentions', () => {
		expect(rewriteMentions('hi @919876543210 and @111222333444 and @123456', [RAHUL, PRIYA_LID])).toBe('hi @Rahul Sharma and @Priya and @123456')
	})
	test('messages', () => {
		const m = msg({ id: 'r1', text: 'ping @919876543210', mentions: JSON.stringify([RAHUL]), quoted_id: 'q', quoted_sender_jid: PRIYA, quoted_text: 'earlier' })
		const v = toMessageView(m, { reactions: true })
		expect(v.text).toBe('ping @Rahul Sharma')
		expect(v.reactions?.[0]).toMatchObject({ emoji: '👍' })
		expect(v.quoted?.sender?.name).toBe('Priya')
		expect(v.time).toBe('1970-01-01 05:46')
		expect(toMessageView(msg({ deleted: 1, text: 'x' })).text).toBeNull()
	})
	test('formatTranscript', () => {
		const rows = [
			msg({ timestamp: 2000, sender_jid: PRIYA, text: 'yes', quoted_id: 'a', quoted_sender_jid: RAHUL, quoted_text: 'Are you coming?', edited: 1 }),
			msg({ timestamp: 1000, text: 'Are you coming?' }),
			msg({ timestamp: 3000, type: 'image', text: 'look' }),
			msg({ timestamp: 3001, type: 'voice' }),
			msg({ timestamp: 3002, type: 'document', media_filename: 'file.pdf' }),
			msg({ timestamp: 3003, type: 'poll', text: 'Lunch?' }),
			msg({ timestamp: 3004, deleted: 1 }),
			msg({ timestamp: 3005, from_me: 1, text: 'ok' })
		]
		const lines = formatTranscript(rows).split('\n')
		expect(lines[0]).toBe('[1970-01-01 05:46] Rahul Sharma: Are you coming?')
		expect(lines[1]).toBe('[1970-01-01 05:46] Priya: (↩ Rahul Sharma: "Are you coming?") yes (edited)'.replace('05:46', '06:03'))
		expect(lines.slice(2).map((l) => l.split(': ').slice(1).join(': '))).toEqual(['<image> look', '<voice note>', '<document: file.pdf>', '<poll: Lunch?>', '<deleted message>', 'ok'])
	})
})

describe('time', () => {
	test('date boundaries in Asia/Kolkata', () => {
		// 2026-11-20 00:00 IST = 2026-11-19 18:30 UTC
		const start = Date.UTC(2026, 10, 19, 18, 30, 0) / 1000
		expect(parseTimeInput('2026-11-20')).toBe(start)
		expect(parseTimeInput('2026-11-20', { endOfDay: true })).toBe(start + 86399)
		expect(parseTimeInput('2026-11-20 14:00')).toBe(start + 14 * 3600)
		expect(parseTimeInput('2026-11-20T14:00:00Z')).toBe(Date.UTC(2026, 10, 20, 14) / 1000)
		expect(parseTimeInput('2026-11-20T14:00:00+05:30')).toBe(start + 14 * 3600)
		expect(parseTimeInput('1700000000')).toBe(1700000000)
		expect(parseTimeInput('1700000000000')).toBe(1700000000)
	})
	test('relative and keywords', () => {
		const now = Math.floor(Date.now() / 1000)
		expect(Math.abs(parseTimeInput('24h') - (now - 86400))).toBeLessThanOrEqual(2)
		expect(Math.abs(parseTimeInput('now') - now)).toBeLessThanOrEqual(2)
		expect(parseTimeInput('today', { endOfDay: true }) - parseTimeInput('today')).toBe(86399)
		expect(parseTimeInput('today') - parseTimeInput('yesterday')).toBe(86400)
		expect(() => parseTimeInput('banana')).toThrow(UserError)
	})
})
