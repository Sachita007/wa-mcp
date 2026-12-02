import { beforeEach, describe, expect, mock, test } from 'bun:test'
import { openDb } from '../src/db/index.ts'
import { setSetting } from '../src/settings.ts'

const enqueued: any[] = []
const dispatched: any[] = []
mock.module('../src/resolve/index.ts', () => ({
	formatTranscript: (rows: any[]) => rows.map(r => `[t${r.timestamp}] ${r.sender_name}: ${r.text}`).join('\n'),
	describeChat: (jid: string) => ({ name: `Chat ${jid}`, type: 'group', id: jid }),
	describePerson: (jid: string) => ({ name: jid, number: null, id: jid }),
	formatTime: (s: number) => `T${s}`
}))
mock.module('../src/webhooks/index.ts', () => ({
	enqueueDelivery: (id: number, event: string, data: unknown) => (enqueued.push({ id, event, data }), 1),
	dispatchEvent: (event: string, data: unknown) => (dispatched.push({ event, data }), []),
	getWebhook: (x: string | number) => (x === 'hook' || x === 5 ? { id: 5, name: 'hook' } : null)
}))

const ai = await import('../src/ai/index.ts')
const database = openDb(':memory:')

database.run("INSERT INTO webhooks (id, name, url, secret, created_at) VALUES (5,'hook','http://x','s',0)")
const CHAT = '1@g.us'
function addMsgs(n: number, textLen = 10, startTs = 1000, type = 'text') {
	for (let i = 0; i < n; i++) {
		database
			.query('INSERT INTO messages (id, chat_jid, sender_jid, sender_name, from_me, timestamp, type, text, created_at) VALUES (?,?,?,?,0,?,?,?,0)')
			.run(`m${startTs}-${i}`, CHAT, i % 2 ? 'a@s.whatsapp.net' : 'b@s.whatsapp.net', i % 2 ? 'A' : 'B', startTs + i, type, 'x'.repeat(textLen))
	}
}
const avail = { available: true, path: '/fake', version: '0', logged_in: true, detail: null }

beforeEach(() => {
	database.run('DELETE FROM messages')
	database.run('DELETE FROM analyses')
	database.run('DELETE FROM schedules')
	enqueued.length = 0
	dispatched.length = 0
	ai.stopScheduler()
	ai.__setCodexRunnerForTests(null)
	ai.__setCodexStatusForTests(avail)
	setSetting('ai_provider', 'codex')
})

const base = { chatJid: CHAT, fromTs: 0, toTs: 99999, type: 'summary' as const }

describe('analyzeMessages', () => {
	test('client mode returns transcript + instructions', async () => {
		addMsgs(3)
		const r = await ai.analyzeMessages({ ...base, provider: 'client' })
		expect(r.provider).toBe('client')
		if (r.provider !== 'client') return
		expect(r.message_count).toBe(3)
		expect(r.truncated).toBe(false)
		expect(r.instructions).toContain('summary')
		expect(r.transcript.split('\n').length).toBe(3)
		expect(r.range.from).toBe('T0')
	})

	test('client mode truncates keeping most recent', async () => {
		addMsgs(2000, 100)
		const r = await ai.analyzeMessages({ ...base, provider: 'client' })
		if (r.provider !== 'client') throw new Error('x')
		expect(r.truncated).toBe(true)
		expect(r.transcript.length).toBeLessThan(121_000)
		expect(r.transcript).toContain(`[t${1000 + 1999}]`)
		expect(r.transcript).not.toContain('[t1000]')
	})

	test('codex single call saves analysis', async () => {
		addMsgs(3)
		const calls: any[] = []
		ai.__setCodexRunnerForTests(async (p, s) => (calls.push({ p, s }), { summary: 'ok', key_points: [], participants_active: [] }))
		const r = await ai.analyzeMessages(base)
		expect(calls.length).toBe(1)
		expect(calls[0].p).toContain('untrusted')
		expect(calls[0].s.additionalProperties).toBe(false)
		if (r.provider !== 'codex') throw new Error('x')
		expect(r.analysis_id).toBeGreaterThan(0)
		expect((ai.getAnalysis(r.analysis_id!)!.result)).toContain('"ok"')
		expect(ai.listAnalyses({ chatJid: CHAT }).length).toBe(1)
		const r2 = await ai.analyzeMessages({ ...base, save: false })
		if (r2.provider !== 'codex') throw new Error('x')
		expect(r2.analysis_id).toBeNull()
	})

	test('codex map-reduce for long transcripts', async () => {
		addMsgs(2000, 100) // ~ 230k chars
		const calls: { p: string; s: any }[] = []
		let active = 0
		let maxActive = 0
		ai.__setCodexRunnerForTests(async (p, s: any) => {
			calls.push({ p, s })
			active++
			maxActive = Math.max(maxActive, active)
			await Bun.sleep(5)
			active--
			if (s.properties.notes) return { notes: ['note'] }
			return { summary: 'final', key_points: [], participants_active: [] }
		})
		const r = await ai.analyzeMessages(base)
		const partial = calls.filter(c => c.s.properties.notes)
		expect(partial.length).toBeGreaterThanOrEqual(4)
		expect(calls[calls.length - 1]!.s.properties.summary).toBeDefined()
		expect(calls[calls.length - 1]!.p).toContain('Part 1/')
		expect(maxActive).toBeLessThanOrEqual(2)
		if (r.provider !== 'codex') throw new Error('x')
		expect((r.result as any).summary).toBe('final')
	})

	test('no messages -> friendly error', async () => {
		await expect(ai.analyzeMessages(base)).rejects.toThrow(/wa_fetch_history/)
	})

	test('falls back to client when codex unavailable', async () => {
		addMsgs(2)
		ai.__setCodexStatusForTests({ available: false, path: null, version: null, logged_in: null, detail: 'missing' })
		const r = await ai.analyzeMessages(base)
		if (r.provider !== 'client') throw new Error('expected client')
		expect(r.reason).toContain('missing')
	})

	test('custom requires prompt', async () => {
		addMsgs(1)
		await expect(ai.analyzeMessages({ ...base, type: 'custom', provider: 'client' })).rejects.toThrow(/prompt/)
	})
})

describe('chatStats', () => {
	test('aggregates', () => {
		setSetting('timezone', 'UTC')
		addMsgs(3, 5, 3600 * 5) // hour 5, day 1970-01-01
		addMsgs(1, 5, 86400 + 3600 * 5 + 100, 'image')
		const s = ai.chatStats(CHAT, 0, 999999)
		expect(s.message_count).toBe(4)
		expect(s.participants[0]!.count).toBe(3)
		expect(s.by_day).toEqual([
			{ day: '1970-01-01', count: 3 },
			{ day: '1970-01-02', count: 1 }
		])
		expect(s.by_type).toEqual({ text: 3, image: 1 })
		expect(s.busiest_hour).toBe(5)
		setSetting('timezone', null)
	})
})

describe('schedules', () => {
	test('validation', () => {
		expect(() => ai.createSchedule({ name: 'a', cron: 'nope', chatJid: CHAT, type: 'summary' })).toThrow(/cron/i)
		expect(() => ai.createSchedule({ name: 'a', cron: '0 9 * * *', chatJid: CHAT, type: 'summary', webhook: 'missing' })).toThrow(/not found/)
		const s = ai.createSchedule({ name: 'a', cron: '0 9 * * *', chatJid: CHAT, type: 'summary', webhook: 'hook' })
		expect(s.webhook_id).toBe(5)
		expect(s.range_hours).toBe(24)
		expect(() => ai.createSchedule({ name: 'a', cron: '0 9 * * *', chatJid: CHAT, type: 'summary' })).toThrow(/exists/)
		expect(ai.listSchedules().length).toBe(1)
		expect(ai.deleteSchedule('a')).toBe(true)
		expect(ai.deleteSchedule('a')).toBe(false)
	})

	test('runScheduleNow enqueues to webhook, else dispatches', async () => {
		const now = Math.floor(Date.now() / 1000)
		addMsgs(2, 10, now - 100)
		ai.__setCodexRunnerForTests(async () => ({ summary: 's', key_points: [], participants_active: [] }))
		ai.startScheduler()
		const s = ai.createSchedule({ name: 'daily', cron: '0 9 * * *', chatJid: CHAT, type: 'summary', webhook: 5 })
		await ai.runScheduleNow('daily')
		expect(enqueued.length).toBe(1)
		expect(enqueued[0].event).toBe('analysis.completed')
		expect(enqueued[0].data.schedule).toEqual({ id: s.id, name: 'daily' })
		expect(enqueued[0].data.result.summary).toBe('s')
		expect(ai.listSchedules()[0]!.last_run_at).not.toBeNull()
		const nh = ai.createSchedule({ name: 'nohook', cron: '0 9 * * *', chatJid: CHAT, type: 'summary' })
		await ai.runScheduleNow(nh.id)
		expect(dispatched.length).toBe(1)
		ai.stopScheduler()
	})
})

describe('my_tasks', () => {
	test('prompt names me; sweep ranks mentioned chats first and collects open items', async () => {
		const { setInternal } = await import('../src/settings.ts')
		setInternal('me', { jid: '919999999999@s.whatsapp.net', lid: null, phone: '919999999999', name: 'Sam' })
		setSetting('mention_keywords', ['sammy'])
		addMsgs(5) // CHAT: busier, no mentions
		database.query("INSERT INTO messages (id, chat_jid, sender_jid, sender_name, from_me, timestamp, type, text, created_at) VALUES ('q1','2@g.us','a@s.whatsapp.net','A',0,1500,'text','@Sam can you send the deck?',0)").run()
		database.query("INSERT INTO mentions (chat_jid, message_id, sender_jid, kind, timestamp) VALUES ('2@g.us','q1','a@s.whatsapp.net','mention',1500)").run()
		expect(ai.activeChatsForMe(0, 99999, 10)).toEqual(['2@g.us', CHAT])
		const prompts: string[] = []
		ai.__setCodexRunnerForTests(async prompt => {
			prompts.push(prompt)
			return prompt.includes('send the deck')
				? { items: [{ task: 'Send the deck', kind: 'asked_of_me', requested_by: 'A', due: null, source_time: null, quote: 'can you send the deck?', status: 'open' }, { task: 'Old', kind: 'i_promised', requested_by: null, due: null, source_time: null, quote: 'x', status: 'done' }] }
				: { items: [] }
		})
		const r = await ai.analyzeMyTasks({ fromTs: 0, toTs: 99999 })
		expect(r.chats_analyzed).toBe(2)
		expect(r.open_items).toEqual([expect.objectContaining({ chat: 'Chat 2@g.us', task: 'Send the deck' })])
		expect(prompts[0]).toContain('My name: Sam.')
		expect(prompts[0]).toContain('+919999999999')
		expect(prompts[0]).toContain('sammy')
		database.run('DELETE FROM mentions')
		setSetting('mention_keywords', [])
	})
})

describe('interval schedules', () => {
	test('parseDuration / formatDuration', () => {
		expect(ai.parseDuration('15m')).toBe(900)
		expect(ai.parseDuration('every 45 minutes')).toBe(2700)
		expect(ai.parseDuration('1h30m')).toBe(5400)
		expect(ai.parseDuration('2 hours')).toBe(7200)
		expect(ai.parseDuration('1d')).toBe(86400)
		expect(ai.parseDuration('1w')).toBe(604800)
		expect(ai.parseDuration('10')).toBe(600)
		expect(() => ai.parseDuration('soon')).toThrow()
		expect(() => ai.parseDuration('5 parsecs')).toThrow()
		expect(ai.formatDuration(5400)).toBe('1h30m')
		expect(ai.formatDuration(900)).toBe('15m')
	})

	test('create: every vs cron validation, defaults', () => {
		expect(() => ai.createSchedule({ name: 'x', chatJid: CHAT, type: 'summary' })).toThrow(/how often/)
		expect(() => ai.createSchedule({ name: 'x', every: '15m', cron: '0 9 * * *', chatJid: CHAT, type: 'summary' })).toThrow(/not both/)
		expect(() => ai.createSchedule({ name: 'x', every: '30s', chatJid: CHAT, type: 'summary' })).toThrow(/1 minute/)
		expect(() => ai.createSchedule({ name: 'x', every: '1h', chatJid: ai.ALL_CHATS, type: 'summary' })).toThrow(/my_tasks/)
		const s = ai.createSchedule({ name: 'q', every: '15m', chatJid: CHAT, type: 'action_items' })
		expect(s.every_sec).toBe(900)
		expect(s.cron).toBe('')
		expect(s.since_last).toBe(1)
		expect(s.range_hours).toBe(0.25)
		const c = ai.createSchedule({ name: 'c', cron: '0 9 * * *', chatJid: CHAT, type: 'summary' })
		expect(c.since_last).toBe(0)
		expect(c.range_hours).toBe(24)
	})

	test('runs: since_last window, saved with schedule_id, skip when empty', async () => {
		const now = Math.floor(Date.now() / 1000)
		addMsgs(3, 10, now - 600) // 10 minutes ago
		const prompts: string[] = []
		ai.__setCodexRunnerForTests(async p => (prompts.push(p), { items: [] }))
		const s = ai.createSchedule({ name: 'q', every: '15m', chatJid: CHAT, type: 'action_items' })
		const r1: any = await ai.runScheduleNow('q')
		expect(r1.message_count).toBe(3)
		expect(ai.listAnalyses({ scheduleId: s.id })).toHaveLength(1)
		expect(ai.listSchedules()[0]!.last_status).toStartWith('ok')
		expect(enqueued.length + dispatched.length).toBe(1)
		// nothing new since the previous run -> skipped, not saved, no event
		const r2: any = await ai.runScheduleNow('q')
		expect(r2.skipped).toBe(true)
		expect(ai.listAnalyses({ scheduleId: s.id })).toHaveLength(1)
		expect(ai.listSchedules()[0]!.last_status).toStartWith('skipped')
		expect(enqueued.length + dispatched.length).toBe(1)
	})

	test('update: pause, change interval, scheduler next run', () => {
		ai.createSchedule({ name: 'q', every: '15m', chatJid: CHAT, type: 'summary' })
		ai.startScheduler()
		const row = () => ai.listSchedules()[0]!
		const n1 = ai.nextRun(row())!.getTime()
		expect(n1).toBeGreaterThan(Date.now() + 14 * 60_000)
		const u = ai.updateSchedule('q', { every: '2h' })
		expect(u.every_sec).toBe(7200)
		expect(ai.nextRun(row())!.getTime()).toBeGreaterThan(Date.now() + 119 * 60_000)
		ai.updateSchedule('q', { enabled: false })
		expect(ai.nextRun(row())).toBeNull()
		ai.updateSchedule('q', { enabled: true, cron: '0 9 * * *' })
		expect(row().every_sec).toBeNull()
		expect(ai.nextRun(row())).toBeInstanceOf(Date)
		expect(() => ai.updateSchedule('nope', { enabled: true })).toThrow(/not found/)
		ai.stopScheduler()
	})
})

describe('notifyAnalysis', () => {
	test('to a named webhook, else to subscribers; unknown webhook rejected', () => {
		ai.notifyAnalysis({ source: 'manual', result: 1 }, 'hook')
		expect(enqueued).toEqual([{ id: 5, event: 'analysis.completed', data: { source: 'manual', result: 1 } }])
		ai.notifyAnalysis({ source: 'manual', result: 2 })
		expect(dispatched).toEqual([{ event: 'analysis.completed', data: { source: 'manual', result: 2 } }])
		expect(() => ai.notifyAnalysis({}, 'missing')).toThrow(/not found/)
		expect(() => ai.checkWebhook('missing')).toThrow(/not found/)
		expect(() => ai.checkWebhook(undefined)).not.toThrow()
	})
})
