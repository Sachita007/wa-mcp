import { afterAll, beforeAll, expect, mock, test } from 'bun:test'
import { createHmac } from 'node:crypto'

mock.module('../src/resolve/index.ts', () => ({
	describePerson: (jid: string | null) => ({ name: jid ?? 'Unknown', number: null, id: jid ?? '' }),
	describeChat: (jid: string) => ({ name: jid, type: jid.endsWith('@g.us') ? 'group' : 'dm', id: jid }),
	toMessageView: (r: { id: string; text: string | null; chat_jid: string }) => ({ id: r.id, text: r.text, chat: { id: r.chat_jid } }),
	formatTime: () => 'now'
}))

const { openDb } = await import('../src/db/index.ts')
openDb(':memory:')
const wh = await import('../src/webhooks/index.ts')

interface Hit {
	headers: Headers
	body: string
}
let hits: Hit[] = []
let failNext = 0
const server = Bun.serve({
	port: 0,
	async fetch(req) {
		hits.push({ headers: req.headers, body: await req.text() })
		if (failNext > 0) {
			failNext--
			return new Response('no', { status: 500 })
		}
		return new Response('ok')
	}
})
const url = `http://127.0.0.1:${server.port}/hook`

async function waitFor(fn: () => boolean, ms = 3000) {
	const end = Date.now() + ms
	while (!fn() && Date.now() < end) await Bun.sleep(10)
	expect(fn()).toBe(true)
}

beforeAll(() => {
	wh.__setBackoffForTests([10, 10])
	wh.startWebhooks()
})
afterAll(() => {
	wh.stopWebhooks()
	server.stop(true)
})

test('CRUD and validation', () => {
	const w = wh.createWebhook({ name: 'Main', url })
	expect(w.secret).toHaveLength(64)
	expect(w.events).toEqual(['*'])
	expect(() => wh.createWebhook({ name: 'main', url })).toThrow()
	expect(() => wh.createWebhook({ name: 'bad', url: 'ftp://x' })).toThrow()
	expect(() => wh.createWebhook({ name: 'bad2', url, events: ['nope'] })).toThrow()
	expect(wh.getWebhook('MAIN')?.id).toBe(w.id)
	expect(wh.getWebhook(String(w.id))?.name).toBe('Main')
	const u = wh.updateWebhook('main', { events: ['reaction'], enabled: false })
	expect(u.events).toEqual(['reaction'])
	expect(u.enabled).toBe(false)
	expect(wh.updateWebhook(w.id, { rotate_secret: true }).secret).toBeTruthy()
	expect(wh.listWebhooks().length).toBe(1)
	expect(wh.deleteWebhook('Main')).toBe(true)
	expect(wh.deleteWebhook('Main')).toBe(false)
})

test('signed delivery, event filters, retry', async () => {
	const w = wh.createWebhook({ name: 'sig', url, events: ['reaction'], secret: 'topsecret' })
	hits = []
	expect(wh.dispatchEvent('message.received', { a: 1 })).toEqual([])
	const [id] = wh.dispatchEvent('reaction', { emoji: 'x' })
	await waitFor(() => hits.length === 1)
	const h = hits[0]!
	const ts = h.headers.get('x-wa-mcp-timestamp')!
	const expected = 'sha256=' + createHmac('sha256', 'topsecret').update(`${ts}.${h.body}`).digest('hex')
	expect(h.headers.get('x-wa-mcp-signature')).toBe(expected)
	expect(h.headers.get('x-wa-mcp-event')).toBe('reaction')
	const body = JSON.parse(h.body)
	expect(body.delivery_id).toBe(id)
	expect(body.data).toEqual({ emoji: 'x' })
	await waitFor(() => wh.listDeliveries({ webhook: w.id })[0]?.status === 'success')

	// retry on 500 then success
	hits = []
	failNext = 1
	const d2 = wh.enqueueDelivery(w.id, 'reaction', { n: 2 })
	await waitFor(() => wh.listDeliveries({ webhook: w.id }).find(d => d.id === d2)?.status === 'success')
	expect(hits.length).toBe(2)
	expect(wh.listDeliveries({ webhook: w.id }).find(d => d.id === d2)!.attempts).toBe(2)

	// permanent failure then manual retry
	hits = []
	failNext = 10
	const d3 = wh.enqueueDelivery(w.id, 'reaction', { n: 3 })
	await waitFor(() => wh.listDeliveries({ status: 'failed' }).some(d => d.id === d3))
	failNext = 0
	wh.retryDelivery(d3)
	await waitFor(() => wh.listDeliveries({ webhook: w.id }).find(d => d.id === d3)?.status === 'success')
})

test('testWebhook', async () => {
	const w = wh.createWebhook({ name: 'tw', url, secret: 's' })
	hits = []
	const r = await wh.testWebhook(w.id)
	expect(r.ok).toBe(true)
	expect(JSON.parse(hits[0]!.body).event).toBe('test')
	expect(wh.listDeliveries({ webhook: w.id })[0]!.event).toBe('test')
})
