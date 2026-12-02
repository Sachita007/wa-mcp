import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { db } from '../../db/index.ts'
import { toMessageView } from '../../resolve/index.ts'
import { type MessageRow, UserError } from '../../types.ts'
import { TIME_HELP, clamp, decodeCursor, defineTool, encodeCursor, jidVariants, parseFrom, parseTo, resolveChat } from '../util.ts'

type MentionJoin = MessageRow & { mention_id: number; mention_kind: string; mention_read: number }

export function listMentions(opts: { unreadOnly?: boolean; chat?: string; fromTs?: number; toTs?: number; kind?: string; limit: number; cursor?: string }) {
	const where: string[] = []
	const params: (string | number)[] = []
	if (opts.unreadOnly) where.push('mn.read = 0')
	if (opts.chat) {
		const vs = jidVariants(resolveChat(opts.chat).jid)
		where.push(`mn.chat_jid IN (${vs.map(() => '?').join(',')})`)
		params.push(...vs)
	}
	if (opts.fromTs !== undefined) (where.push('mn.timestamp >= ?'), params.push(opts.fromTs))
	if (opts.toTs !== undefined) (where.push('mn.timestamp <= ?'), params.push(opts.toTs))
	if (opts.kind) (where.push('mn.kind = ?'), params.push(opts.kind))
	const cur = decodeCursor(opts.cursor)
	if (cur) (where.push('(mn.timestamp, mn.id) < (?, ?)'), params.push(cur.ts, cur.id))
	const rows = db()
		.query(
			`SELECT m.rowid AS rowid, m.*, mn.id AS mention_id, mn.kind AS mention_kind, mn.read AS mention_read
			 FROM mentions mn JOIN messages m ON m.chat_jid = mn.chat_jid AND m.id = mn.message_id
			 ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
			 ORDER BY mn.timestamp DESC, mn.id DESC LIMIT ${opts.limit + 1}`
		)
		.all(...params) as MentionJoin[]
	let next: string | null = null
	if (rows.length > opts.limit) {
		rows.length = opts.limit
		const last = rows[rows.length - 1]!
		next = encodeCursor(last.timestamp, last.mention_id)
	}
	return {
		count: rows.length,
		next_cursor: next,
		mentions: rows.map((r) => ({ mention_id: r.mention_id, kind: r.mention_kind, read: !!r.mention_read, message: toMessageView(r) }))
	}
}

export function registerMentionTools(server: McpServer) {
	defineTool(
		server,
		'wa_get_mentions',
		{
			title: 'Get mentions',
			description:
				`Messages where you were @mentioned, replied to, or a watched keyword (setting mention_keywords) appeared -- newest first. Defaults to unread only. Filter by chat, kind (mention|reply|keyword) and time range. ${TIME_HELP} Each item has mention_id (for wa_mark_mentions_read), kind, read, and the message. Paginate with next_cursor.`,
			input: {
				unread_only: z.boolean().default(true),
				chat: z.string().optional(),
				since: z.string().optional().describe('Same as from.'),
				from: z.string().optional(),
				to: z.string().optional(),
				kind: z.enum(['mention', 'reply', 'keyword']).optional(),
				limit: z.number().int().min(1).max(200).default(50),
				cursor: z.string().optional()
			},
			hints: { readOnly: true }
		},
		({ unread_only, chat, since, from, to, kind, limit, cursor }) =>
			listMentions({ unreadOnly: unread_only, chat, fromTs: parseFrom(from ?? since), toTs: parseTo(to), kind, limit: clamp(limit, 50, 200), cursor })
	)

	defineTool(
		server,
		'wa_mark_mentions_read',
		{
			title: 'Mark mentions read',
			description: 'Mark mentions as read. Give `ids` (mention_ids), or `chat` (all mentions in that chat), or `all: true` (every unread mention). At least one is required.',
			input: { ids: z.array(z.number().int()).optional(), chat: z.string().optional(), all: z.boolean().optional() },
			hints: { idempotent: true }
		},
		({ ids, chat, all }) => {
			let changes = 0
			if (ids?.length) changes += db().query(`UPDATE mentions SET read = 1 WHERE read = 0 AND id IN (${ids.map(() => '?').join(',')})`).run(...ids).changes
			else if (chat) {
				const vs = jidVariants(resolveChat(chat).jid)
				changes += db().query(`UPDATE mentions SET read = 1 WHERE read = 0 AND chat_jid IN (${vs.map(() => '?').join(',')})`).run(...vs).changes
			} else if (all) changes += db().query('UPDATE mentions SET read = 1 WHERE read = 0').run().changes
			else throw new UserError('Provide ids, chat, or all: true.')
			return { marked_read: changes }
		}
	)
}
