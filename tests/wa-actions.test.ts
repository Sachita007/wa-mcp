import { beforeEach, describe, expect, mock, test } from 'bun:test'
import { openDb } from '../src/db/index.ts'
import { setSetting } from '../src/settings.ts'
import { UserError } from '../src/types.ts'

const stored: unknown[] = []
const raws = new Map<string, any>()
const rows = new Map<string, any>()
const realStore = await import('../src/wa/store.ts')
mock.module('../src/wa/store.ts', () => ({
	...realStore,
	storeMessages: (msgs: unknown[], o: unknown) => {
		stored.push({ msgs, o })
		return []
	},
	upsertGroupMetadata: () => {},
	getRawMessage: (c: string, id: string) => raws.get(`${c}|${id}`) ?? null,
	getMessageRow: (c: string, id: string) => rows.get(`${c}|${id}`) ?? null,
	recordLidMapping: () => {}
}))

const { wa } = await import('../src/wa/client.ts')
const actions = await import('../src/wa/actions.ts')
const { acquireSendSlot, configureRateLimiter, resetRateLimiter } = await import('../src/wa/ratelimit.ts')

openDb(':memory:')

let calls: { fn: string; args: any[] }[] = []
const fakeSock: any = {
	sendMessage: async (...args: any[]) => {
		calls.push({ fn: 'sendMessage', args })
		return { key: { id: 'NEW1', remoteJid: args[0], fromMe: true }, messageTimestamp: 1700000000 }
	},
	groupInviteCode: async () => 'ABC123',
	groupRevokeInvite: async () => 'NEWCODE'
}
Object.defineProperty(wa, 'sock', { get: () => fakeSock, configurable: true })

beforeEach(() => {
	calls = []
	stored.length = 0
	raws.clear()
	rows.clear()
	resetRateLimiter()
	configureRateLimiter({ jitter: false, sleep: async () => {}, maxWaitMs: 60_000 })
})

describe('sendText', () => {
	test('builds payload with mentions and quoted, stores sent message', async () => {
		const quotedMsg = { key: { id: 'Q1', remoteJid: 'g@g.us', fromMe: false } }
		raws.set('g@g.us|Q1', quotedMsg)
		const ref = await actions.sendText('g@g.us', 'hi @x', { replyToId: 'Q1', mentions: ['1@s.whatsapp.net'] })
		expect(calls[0]!.args[0]).toBe('g@g.us')
		expect(calls[0]!.args[1]).toEqual({ text: 'hi @x', mentions: ['1@s.whatsapp.net'] })
		expect(calls[0]!.args[2]).toEqual({ quoted: quotedMsg })
		expect(ref).toEqual({ id: 'NEW1', chat_jid: 'g@g.us', timestamp: 1700000000 })
		expect(stored.length).toBe(1)
		expect((stored[0] as any).o).toEqual({ source: 'sent' })
	})

	test('missing raw for reply throws UserError', async () => {
		await expect(actions.sendText('a@s.whatsapp.net', 'x', { replyToId: 'nope' })).rejects.toBeInstanceOf(UserError)
		expect(calls.length).toBe(0)
	})
})

describe('rate limiter', () => {
	test('blocks after N per minute', async () => {
		setSetting('send_rate_per_minute', 2)
		configureRateLimiter({ maxWaitMs: 1000 })
		await acquireSendSlot()
		await acquireSendSlot()
		await expect(acquireSendSlot()).rejects.toBeInstanceOf(UserError)
	})
})

describe('groups', () => {
	test('groupInviteLink formats URL', async () => {
		expect(await actions.groupInviteLink('g@g.us')).toBe('https://chat.whatsapp.com/ABC123')
		expect(await actions.groupInviteLink('g@g.us', true)).toBe('https://chat.whatsapp.com/NEWCODE')
	})
})

describe('editMessage', () => {
	test('rejects non-own messages', async () => {
		rows.set('a@s.whatsapp.net|M1', { id: 'M1', chat_jid: 'a@s.whatsapp.net', from_me: 0, type: 'text', sender_jid: 'a@s.whatsapp.net' })
		await expect(actions.editMessage('a@s.whatsapp.net', 'M1', 'new')).rejects.toThrow('only edit your own')
		expect(calls.length).toBe(0)
	})
	test('edits own message', async () => {
		rows.set('a@s.whatsapp.net|M2', { id: 'M2', chat_jid: 'a@s.whatsapp.net', from_me: 1, type: 'text', sender_jid: 'me@s.whatsapp.net' })
		await actions.editMessage('a@s.whatsapp.net', 'M2', 'new')
		expect(calls[0]!.args[1].edit).toEqual({ remoteJid: 'a@s.whatsapp.net', id: 'M2', fromMe: true })
		expect(calls[0]!.args[1].text).toBe('new')
	})
})
