import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { db } from '../../db/index.ts'
import { describeChat, formatTime, formatTranscript, toMessageView } from '../../resolve/index.ts'
import { type ChatRow, type MessageRow, UserError } from '../../types.ts'
import { downloadMedia, fetchHistory } from '../../wa/actions.ts'
import { getMessageRow } from '../../wa/store.ts'
import {
	type ContentItem,
	RawResult,
	TIME_HELP,
	clamp,
	defineTool,
	ftsEscape,
	jidVariants,
	parseFrom,
	parseTo,
	queryMessages,
	resolveChat,
	resolvePerson,
	storedChatJid,
	storedSenderJid
} from '../util.ts'

const MESSAGE_TYPES = ['text', 'image', 'video', 'audio', 'voice', 'document', 'sticker', 'location', 'contact', 'poll', 'reaction', 'system', 'other'] as const

/** Chat jids to query for a resolved chat (covers PN/LID variants). */
function chatJids(jid: string): string[] {
	return jidVariants(jid)
}

function preview(r: MessageRow | undefined): string | null {
	if (!r) return null
	if (r.deleted) return '<deleted message>'
	const t = (r.text ?? '').replace(/\s+/g, ' ').trim()
	const body = t || (r.type !== 'text' ? `<${r.type}>` : '')
	return body.length > 120 ? body.slice(0, 120) + '…' : body
}

export function registerMessageTools(server: McpServer) {
	defineTool(
		server,
		'wa_list_chats',
		{
			title: 'List chats',
			description:
				'List chats sorted by most recent activity, with unread count and last-message preview. Filter by type (dm|group|all), unread_only, or `query` (substring of the chat/contact/group name). Returns name, type, number (DMs), id, unread_count, last_message_time, last_message.',
			input: {
				type: z.enum(['dm', 'group', 'all']).default('all'),
				unread_only: z.boolean().default(false),
				query: z.string().optional().describe('Filter by name (case-insensitive substring).'),
				limit: z.number().int().min(1).max(200).default(30)
			},
			hints: { readOnly: true }
		},
		({ type, unread_only, query, limit }) => {
			const where = ["type != 'status'"]
			if (type !== 'all') where.push(`type = '${type}'`)
			if (unread_only) where.push('unread_count > 0')
			const rows = db().query(`SELECT * FROM chats WHERE ${where.join(' AND ')} ORDER BY COALESCE(last_message_at, 0) DESC`).all() as ChatRow[]
			const q = query?.trim().toLowerCase()
			const out: unknown[] = []
			for (const c of rows) {
				const view = describeChat(c.jid)
				if (q && !view.name.toLowerCase().includes(q) && !(view.number ?? '').includes(q.replace(/\D/g, '') || '\0')) continue
				const last = db().query('SELECT * FROM messages WHERE chat_jid = ? ORDER BY timestamp DESC, rowid DESC LIMIT 1').get(c.jid) as MessageRow | undefined
				out.push({
					...view,
					unread_count: c.unread_count,
					last_message_time: c.last_message_at ? formatTime(c.last_message_at) : null,
					last_message: preview(last ?? undefined),
					last_from_me: last ? !!last.from_me : undefined,
					archived: c.archived ? true : undefined
				})
				if (out.length >= limit) break
			}
			return { count: out.length, chats: out }
		}
	)

	defineTool(
		server,
		'wa_get_messages',
		{
			title: 'Get messages',
			description:
				`Read stored messages from a chat (person, group name, phone number or alias), optionally within a time range, from a sender, of a type, or containing text. ${TIME_HELP} ` +
				'`format: "messages"` (default) returns structured MessageView objects; `format: "transcript"` returns a compact "[time] Sender: text" transcript that uses far fewer tokens -- prefer it for summaries and long ranges. ' +
				'Default limit 100 (max 1000), order asc|desc; pass next_cursor back as `cursor` for the next page. `chat` may be omitted to read across all chats (use from/to).',
			input: {
				chat: z.string().optional().describe('Person name/number, group name, or alias.'),
				from: z.string().optional().describe('Start time (inclusive).'),
				to: z.string().optional().describe('End time (inclusive; a bare date means end of that day).'),
				sender: z.string().optional().describe('Only messages sent by this person (name/number).'),
				type: z.enum(MESSAGE_TYPES).optional(),
				query: z.string().optional().describe('Only messages whose text contains this substring.'),
				limit: z.number().int().min(1).max(1000).default(100),
				order: z.enum(['asc', 'desc']).default('asc'),
				cursor: z.string().optional(),
				format: z.enum(['messages', 'transcript']).default('messages')
			},
			hints: { readOnly: true }
		},
		({ chat, from, to, sender, type, query, limit, order, cursor, format }) => {
			const chatEnt = chat ? resolveChat(chat) : null
			const cj = chatEnt ? storedChatJid(chatEnt.jid) : null
			const senderEnt = sender ? resolvePerson(sender) : null
			const res = queryMessages({
				chatJids: chatEnt ? chatJids(chatEnt.jid) : undefined,
				fromTs: parseFrom(from),
				toTs: parseTo(to),
				senderJids: senderEnt ? jidVariants(cj ? storedSenderJid(cj, senderEnt.jid) : senderEnt.jid) : undefined,
				type,
				text: query,
				limit: clamp(limit, 100, 1000),
				order,
				cursor
			})
			const base = {
				chat: chatEnt ? describeChat(chatEnt.jid) : undefined,
				count: res.rows.length,
				next_cursor: res.next_cursor
			}
			if (format === 'transcript') {
				const rows = [...res.rows]
				return `${JSON.stringify({ ...base, format: 'transcript' })}\n${formatTranscript(rows) || '(no messages)'}`
			}
			return { ...base, messages: res.rows.map((r) => toMessageView(r)) }
		}
	)

	defineTool(
		server,
		'wa_search_messages',
		{
			title: 'Search messages',
			description:
				`Full-text search over all stored messages (or one chat). Words are matched as AND terms, the last word as a prefix; quotes/operators are treated literally. Optional chat, from/to, sender filters. ${TIME_HELP} Returns messages with a "snippet" showing the match in [brackets], newest first; paginate with next_cursor.`,
			input: {
				query: z.string().min(1),
				chat: z.string().optional(),
				from: z.string().optional(),
				to: z.string().optional(),
				sender: z.string().optional(),
				limit: z.number().int().min(1).max(200).default(30),
				cursor: z.string().optional()
			},
			hints: { readOnly: true }
		},
		({ query, chat, from, to, sender, limit, cursor }) => {
			const chatEnt = chat ? resolveChat(chat) : null
			const senderEnt = sender ? resolvePerson(sender) : null
			const cj = chatEnt ? storedChatJid(chatEnt.jid) : null
			const res = queryMessages({
				fts: ftsEscape(query),
				chatJids: chatEnt ? chatJids(chatEnt.jid) : undefined,
				fromTs: parseFrom(from),
				toTs: parseTo(to),
				senderJids: senderEnt ? jidVariants(cj ? storedSenderJid(cj, senderEnt.jid) : senderEnt.jid) : undefined,
				limit: clamp(limit, 30, 200),
				order: 'desc',
				cursor
			})
			return {
				count: res.rows.length,
				next_cursor: res.next_cursor,
				results: res.rows.map((r) => ({ snippet: r._snippet, ...toMessageView(r) }))
			}
		}
	)

	defineTool(
		server,
		'wa_get_message',
		{
			title: 'Get one message',
			description: 'Fetch a single message by chat + message_id (ids come from other tools). Returns the full view including quoted message, media info and reactions.',
			input: { chat: z.string(), message_id: z.string() },
			hints: { readOnly: true }
		},
		({ chat, message_id }) => {
			const ent = resolveChat(chat)
			const row = getMessageRow(ent.jid, message_id) ?? getMessageRow(storedChatJid(ent.jid), message_id)
			if (!row) throw new UserError(`Message ${message_id} not found in "${describeChat(ent.jid).name}".`)
			return toMessageView(row, { reactions: true })
		}
	)

	defineTool(
		server,
		'wa_fetch_history',
		{
			title: 'Fetch older history',
			description:
				'Ask WhatsApp (via the phone) for older messages of a chat than what is stored. Asynchronous: messages arrive in the background within seconds; then read them with wa_get_messages. count max 200. Requires a connection and at least one stored message in the chat.',
			input: { chat: z.string(), count: z.number().int().min(1).max(200).default(50) },
			hints: { idempotent: true, openWorld: true }
		},
		async ({ chat, count }) => {
			const ent = resolveChat(chat)
			const r = await fetchHistory(storedChatJid(ent.jid), count)
			return { chat: describeChat(ent.jid), requested: r.requested, oldest_known: r.before_timestamp ? formatTime(r.before_timestamp) : null, note: 'Older messages will arrive shortly; call wa_get_messages again in a few seconds.' }
		}
	)

	defineTool(
		server,
		'wa_download_media',
		{
			title: 'Download media',
			description: 'Download the media of an image/video/audio/document/sticker message to local disk. Returns the file path, mimetype and size; images under 1 MB are also returned inline so you can look at them.',
			input: { chat: z.string(), message_id: z.string() },
			hints: { idempotent: true, openWorld: true }
		},
		async ({ chat, message_id }) => {
			const ent = resolveChat(chat)
			const cj = getMessageRow(ent.jid, message_id)?.chat_jid ?? storedChatJid(ent.jid)
			const r = await downloadMedia(cj, message_id)
			const content: ContentItem[] = [{ type: 'text', text: JSON.stringify({ path: r.path, mimetype: r.mimetype, size: r.size }) }]
			if (r.mimetype?.startsWith('image/') && r.size < 1_000_000) {
				const data = Buffer.from(await Bun.file(r.path).arrayBuffer()).toString('base64')
				content.push({ type: 'image', data, mimeType: r.mimetype.split(';')[0]! })
			}
			return new RawResult(content)
		}
	)
}
