import { beforeAll, expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'

const { openDb, db } = await import('../src/db/index.ts')
openDb(':memory:')
const { setSetting } = await import('../src/settings.ts')
const { createMcpServer, handleMcpRequest, closeMcpSessions } = await import('../src/mcp/server.ts')

const GROUP = '120363000000000001@g.us'
const ALICE = '919876543210@s.whatsapp.net'
const BOB = '14155550101@s.whatsapp.net'
const ALICE2 = '447700900123@s.whatsapp.net'
const T0 = Math.floor(Date.UTC(2026, 10, 20, 10, 0, 0) / 1000) // 2026-11-20 10:00 UTC

let client: Client

function msg(id: string, chat: string, sender: string, ts: number, text: string, extra: { from_me?: number } = {}) {
	db()
		.query('INSERT INTO messages (id, chat_jid, sender_jid, sender_phone, sender_name, from_me, timestamp, type, text, mentions, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
		.run(id, chat, sender, sender.split('@')[0]!, null, extra.from_me ?? 0, ts, 'text', text, '[]', ts * 1000)
}

beforeAll(async () => {
	setSetting('timezone', 'UTC')
	const c = db().query('INSERT INTO contacts (jid, phone, saved_name, updated_at) VALUES (?,?,?,?)')
	c.run(ALICE, '919876543210', 'Alice Smith', 1)
	c.run(BOB, '14155550101', 'Bob Jones', 1)
	c.run(ALICE2, '447700900123', 'Alice Brown', 1)
	const ch = db().query('INSERT INTO chats (jid, type, name, unread_count, last_message_at, updated_at) VALUES (?,?,?,?,?,?)')
	ch.run(GROUP, 'group', 'Project Team', 2, T0 + 300, 1)
	ch.run(BOB, 'dm', 'Bob Jones', 0, T0 + 50, 1)
	db().query('INSERT INTO groups (jid, subject, size, updated_at) VALUES (?,?,?,?)').run(GROUP, 'Project Team', 3, 1)
	msg('G1', GROUP, ALICE, T0, 'Kickoff meeting tomorrow')
	msg('G2', GROUP, BOB, T0 + 100, 'Budget approved by finance')
	msg('G3', GROUP, ALICE, T0 + 300, 'Please review the budget doc')
	msg('D1', BOB, BOB, T0 + 50, 'Lunch today?')
	msg('G0', GROUP, ALICE, T0 - 3 * 86400, 'Old message from before')
	db().query('INSERT INTO mentions (chat_jid, message_id, sender_jid, kind, timestamp, read) VALUES (?,?,?,?,?,0)').run(GROUP, 'G3', ALICE, 'mention', T0 + 300)

	const server = createMcpServer()
	const [a, b] = InMemoryTransport.createLinkedPair()
	client = new Client({ name: 'test', version: '1' })
	await Promise.all([server.connect(a), client.connect(b)])
})

async function call(name: string, args: Record<string, unknown> = {}) {
	const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text?: string }[] }
	const text = r.content.map((c) => c.text ?? '').join('\n')
	return { isError: !!r.isError, text, json: () => JSON.parse(text.split('\n')[0]!) as any, full: () => JSON.parse(text) as any }
}

const EXPECTED = `wa_status wa_connect wa_logout wa_list_chats wa_get_messages wa_search_messages wa_get_message wa_fetch_history wa_download_media
wa_send_text wa_send_media wa_send_location wa_send_poll wa_send_contact wa_react wa_edit_message wa_delete_message wa_mark_read
wa_list_groups wa_get_group wa_group_create wa_group_participants wa_group_update wa_group_invite_link wa_group_leave
wa_resolve wa_find_contact wa_find_group wa_check_number wa_get_profile wa_block wa_alias_set wa_alias_list wa_alias_delete wa_contact_rename
wa_get_mentions wa_mark_mentions_read
wa_webhook_create wa_webhook_list wa_webhook_update wa_webhook_delete wa_webhook_test wa_webhook_deliveries wa_webhook_retry
wa_rule_create wa_rule_list wa_rule_update wa_rule_delete
wa_analyze_messages wa_get_analysis wa_list_analyses wa_chat_stats wa_schedule_create wa_schedule_list wa_schedule_delete wa_schedule_run
wa_get_settings wa_update_settings wa_export_chat`
	.split(/\s+/)
	.filter(Boolean)

test('lists all tools with descriptions and annotations', async () => {
	const { tools } = await client.listTools()
	const names = new Set(tools.map((t) => t.name))
	for (const n of EXPECTED) expect(names.has(n)).toBe(true)
	for (const t of tools) {
		expect(t.description && t.description.length > 20).toBe(true)
		expect(t.annotations).toBeDefined()
	}
	expect(tools.find((t) => t.name === 'wa_get_messages')!.annotations!.readOnlyHint).toBe(true)
	expect(tools.find((t) => t.name === 'wa_send_text')!.annotations!.readOnlyHint).toBe(false)
})

test('resources and prompts are listed', async () => {
	const { resources } = await client.listResources()
	expect(resources.map((r) => r.uri).sort()).toEqual(['whatsapp://chats', 'whatsapp://mentions/unread', 'whatsapp://status'])
	const { prompts } = await client.listPrompts()
	expect(prompts.map((p) => p.name).sort()).toEqual(['catch_up', 'daily_digest'])
	const r = await client.readResource({ uri: 'whatsapp://chats' })
	expect(JSON.parse((r.contents[0] as { text: string }).text).chats.length).toBe(2)
})

test('wa_resolve by number, name and ambiguity', async () => {
	const byNum = (await call('wa_resolve', { input: '+91 98765 43210' })).json()
	expect(byNum.status).toBe('ok')
	expect(byNum.match.name).toBe('Alice Smith')
	const byName = (await call('wa_resolve', { input: 'Bob Jones' })).json()
	expect(byName.match.number).toBe('+14155550101')
	const amb = (await call('wa_resolve', { input: 'Alice' })).json()
	expect(amb.status).toBe('ambiguous')
	expect(amb.candidates.length).toBe(2)
	const grp = (await call('wa_resolve', { input: 'project team', kind: 'group' })).json()
	expect(grp.match.type).toBe('group')
})

test('wa_get_messages with date range, transcript format and paging', async () => {
	const r = await call('wa_get_messages', { chat: 'Project Team', from: '2026-11-20', to: '2026-11-20' })
	const j = r.json()
	expect(j.count).toBe(3)
	expect(j.messages.map((m: any) => m.id)).toEqual(['G1', 'G2', 'G3'])
	expect(j.messages[0].sender.name).toBe('Alice Smith')
	expect(j.messages[0].time).toBe('2026-11-20 10:00')

	const t = await call('wa_get_messages', { chat: 'Project Team', from: '2026-11-20', to: '2026-11-20', format: 'transcript' })
	expect(t.text).toContain('[2026-11-20 10:00] Alice Smith: Kickoff meeting tomorrow')
	expect(t.text).not.toContain('Old message')

	const p1 = (await call('wa_get_messages', { chat: 'Project Team', limit: 2, order: 'desc' })).json()
	expect(p1.messages.map((m: any) => m.id)).toEqual(['G3', 'G2'])
	expect(p1.next_cursor).toBeTruthy()
	const p2 = (await call('wa_get_messages', { chat: 'Project Team', limit: 2, order: 'desc', cursor: p1.next_cursor })).json()
	expect(p2.messages.map((m: any) => m.id)).toEqual(['G1', 'G0'])
	expect(p2.next_cursor).toBeNull()

	const bySender = (await call('wa_get_messages', { chat: 'Project Team', sender: 'Bob Jones' })).json()
	expect(bySender.messages.map((m: any) => m.id)).toEqual(['G2'])

	const bad = await call('wa_get_messages', { chat: 'Project Team', from: 'garbage' })
	expect(bad.isError).toBe(true)
})

test('wa_search_messages (FTS, safe escaping)', async () => {
	const r = (await call('wa_search_messages', { query: 'budget' })).json()
	expect(r.count).toBe(2)
	expect(r.results[0].snippet).toContain('[')
	const inChat = (await call('wa_search_messages', { query: 'lunch', chat: 'Bob Jones' })).json()
	expect(inChat.results.map((m: any) => m.id)).toEqual(['D1'])
	const weird = await call('wa_search_messages', { query: 'budget" OR (* NEAR' })
	expect(weird.isError).toBe(false)
})

test('wa_get_mentions and wa_mark_mentions_read', async () => {
	const r = (await call('wa_get_mentions', {})).json()
	expect(r.count).toBe(1)
	expect(r.mentions[0].kind).toBe('mention')
	expect(r.mentions[0].message.id).toBe('G3')
	const none = (await call('wa_mark_mentions_read', { ids: [r.mentions[0].mention_id] })).json()
	expect(none.marked_read).toBe(1)
	expect((await call('wa_get_mentions', {})).json().count).toBe(0)
	expect((await call('wa_mark_mentions_read', {})).isError).toBe(true)
})

test('webhook create/list and rule create resolving a group name', async () => {
	const created = (await call('wa_webhook_create', { name: 'hook1', url: 'http://127.0.0.1:9/x' })).json()
	expect(created.secret.length).toBeGreaterThan(8)
	expect(created.name).toBe('hook1')
	const list = (await call('wa_webhook_list')).json()
	expect(list.webhooks.length).toBe(1)
	expect(list.webhooks[0].secret).toBeUndefined()

	const rule = (await call('wa_rule_create', { name: 'r1', trigger: 'mention', chats: ['Project Team'], webhook: 'hook1' })).json()
	expect(rule.chats[0].id).toBe(GROUP)
	expect(rule.chats[0].name).toBe('Project Team')
	const missing = await call('wa_rule_create', { name: 'r2', trigger: 'mention', chats: ['No Such Group'], webhook: 'hook1' })
	expect(missing.isError).toBe(true)
	const upd = (await call('wa_rule_update', { rule: 'r1', enabled: false })).json()
	expect(upd.enabled).toBe(false)
	expect(upd.chats[0].id).toBe(GROUP)
})

test('wa_update_settings validates', async () => {
	const bad = await call('wa_update_settings', { settings: { timezone: 'Mars/Phobos' } })
	expect(bad.isError).toBe(true)
	expect(bad.text).toContain('timezone')
	const unknown = await call('wa_update_settings', { settings: { nope: 1 } })
	expect(unknown.isError).toBe(true)
	const ok = (await call('wa_update_settings', { settings: { mention_keywords: ['sam'], timezone: 'Asia/Kolkata' } })).json()
	expect(ok.mention_keywords).toEqual(['sam'])
	expect(ok.timezone).toBe('Asia/Kolkata')
	setSetting('timezone', 'UTC')
})

test('wa_send_text while disconnected reports not connected; ambiguous target lists candidates', async () => {
	const r = await call('wa_send_text', { target: 'Bob Jones', text: 'hi' })
	expect(r.isError).toBe(true)
	expect(r.text.toLowerCase()).toContain('not connected')
	const amb = await call('wa_send_text', { target: 'Alice', text: 'hi' })
	expect(amb.isError).toBe(true)
	expect(amb.text).toContain('Alice Brown')
	expect(amb.text).toContain('Candidates')
})

test('wa_list_chats, wa_get_group, wa_find_contact, aliases', async () => {
	const chats = (await call('wa_list_chats', { type: 'group' })).json()
	expect(chats.chats[0].name).toBe('Project Team')
	expect(chats.chats[0].unread_count).toBe(2)
	expect(chats.chats[0].last_message).toContain('review the budget')
	expect((await call('wa_list_groups')).json().groups.length).toBe(1)
	const f = (await call('wa_find_contact', { query: 'alice' })).json()
	expect(f.count).toBe(2)
	const byDigits = (await call('wa_find_contact', { query: '4155550' })).json()
	expect(byDigits.contacts[0].name).toBe('Bob Jones')
	await call('wa_alias_set', { alias: 'boss', target: 'Alice Smith' })
	expect((await call('wa_resolve', { input: 'boss' })).json().match.name).toBe('Alice Smith')
	expect((await call('wa_alias_list')).json().aliases.length).toBe(1)
	expect((await call('wa_alias_delete', { alias: 'boss' })).isError).toBe(false)
	expect((await call('wa_logout', { confirm: false })).isError).toBe(true)
})

test('wa_chat_stats and wa_export_chat', async () => {
	const s = (await call('wa_chat_stats', { chat: 'Project Team', from: '2026-11-01', to: '2026-11-30' })).json()
	expect(s.message_count).toBe(4)
	expect(s.participants[0].name).toBe('Alice Smith')
	process.env.WA_MCP_DATA_DIR = ''
	const { setDataDir } = await import('../src/config.ts')
	setDataDir(`/tmp/wa-mcp-test-${process.pid}`)
	const e = (await call('wa_export_chat', { chat: 'Project Team', format: 'csv' })).json()
	expect(e.count).toBe(4)
	expect(await Bun.file(e.path).text()).toContain('Kickoff meeting tomorrow')
})

test('HTTP: initialize creates a session, unknown session 404s', async () => {
	const init = {
		jsonrpc: '2.0',
		id: 1,
		method: 'initialize',
		params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } }
	}
	const res = await handleMcpRequest(
		new Request('http://localhost/mcp', {
			method: 'POST',
			headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
			body: JSON.stringify(init)
		})
	)
	expect(res.status).toBe(200)
	const sid = res.headers.get('mcp-session-id')
	expect(sid).toBeTruthy()
	await res.text()

	const bad = await handleMcpRequest(new Request('http://localhost/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-session-id': 'nope' }, body: '{}' }))
	expect(bad.status).toBe(404)
	const noSession = await handleMcpRequest(new Request('http://localhost/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) }))
	expect(noSession.status).toBe(400)
	await closeMcpSessions()
})
