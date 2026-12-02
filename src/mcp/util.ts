// Shared helpers for MCP tools: tool definition wrapper, target resolution, message queries, pagination.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { z } from 'zod'
import { db } from '../db/index.ts'
import { childLogger } from '../logger.ts'
import { parseTimeInput, requireOne } from '../resolve/index.ts'
import { type EntityKind, type MessageRow, type ResolvedEntity, UserError } from '../types.ts'

const log = childLogger('mcp')

export type ContentItem = CallToolResult['content'][number]

/** Return this from a handler to send custom content items (e.g. images) instead of JSON text. */
export class RawResult {
	constructor(public content: ContentItem[]) {}
}

export interface ToolHints {
	/** Does not change anything (default false). */
	readOnly?: boolean
	/** May delete/overwrite data or cannot be undone (default false). */
	destructive?: boolean
	/** Repeating the call with the same args has no extra effect (default false). */
	idempotent?: boolean
	/** Talks to the outside world (WhatsApp network, webhooks, URLs). Default false. */
	openWorld?: boolean
}

export interface ToolConfig<S extends z.ZodRawShape> {
	title: string
	description: string
	input: S
	hints?: ToolHints
}

function toText(result: unknown): string {
	if (typeof result === 'string') return result
	if (result === undefined) return 'ok'
	return JSON.stringify(result)
}

export function errorResult(e: unknown): CallToolResult {
	if (e instanceof UserError) {
		let text = e.message
		const d = e.details as unknown
		if (Array.isArray(d) && d.length) {
			const lines = d
				.filter((c): c is { name: string; number?: string | null; kind?: string } => !!c && typeof c === 'object' && 'name' in c)
				.map((c) => `- ${c.name}${c.number ? ` (${c.number})` : ''}${c.kind ? ` [${c.kind}]` : ''}`)
			if (lines.length) text += `\nCandidates:\n${lines.join('\n')}\nAsk the user which one they mean, or retry with the full number.`
		} else if (d && typeof d === 'object' && Object.keys(d).length) {
			text += `\nDetails: ${JSON.stringify(d)}`
		}
		return { isError: true, content: [{ type: 'text', text }] }
	}
	log.error({ err: e }, 'tool failed')
	return { isError: true, content: [{ type: 'text', text: 'Internal error while running this tool. Check the wa-mcp server logs.' }] }
}

export function defineTool<S extends z.ZodRawShape>(
	server: McpServer,
	name: string,
	cfg: ToolConfig<S>,
	handler: (args: z.infer<z.ZodObject<S>>) => unknown | Promise<unknown>
) {
	const h = cfg.hints ?? {}
	server.registerTool(
		name,
		{
			title: cfg.title,
			description: cfg.description,
			inputSchema: cfg.input,
			annotations: {
				title: cfg.title,
				readOnlyHint: !!h.readOnly,
				destructiveHint: h.readOnly ? false : !!h.destructive,
				idempotentHint: h.readOnly ? true : !!h.idempotent,
				openWorldHint: !!h.openWorld
			}
		},
		(async (args: unknown) => {
			try {
				const result = await handler(args as z.infer<z.ZodObject<S>>)
				if (result instanceof RawResult) return { content: result.content } satisfies CallToolResult
				return { content: [{ type: 'text', text: toText(result) }] } satisfies CallToolResult
			} catch (e) {
				return errorResult(e)
			}
		}) as never
	)
}

// ---------------------------------------------------------------- resolution

/** Resolve a free-form person/group/chat string to an entity (throws UserError with candidates). */
export function resolveTarget(input: string, kinds: EntityKind[], forSend = false): ResolvedEntity {
	return requireOne(input, { kinds, forSend })
}
export const resolvePerson = (input: string, forSend = false) => resolveTarget(input, ['person'], forSend)
export const resolveGroup = (input: string, forSend = false) => resolveTarget(input, ['group'], forSend)
export const resolveChat = (input: string, forSend = false) => resolveTarget(input, ['person', 'group', 'chat'], forSend)

/** All JIDs that may represent the same person/chat in stored data (PN <-> LID). */
export function jidVariants(jid: string): string[] {
	const out = new Set<string>([jid])
	const base = jid.replace(/:\d+@/, '@')
	out.add(base)
	if (base.endsWith('@lid')) {
		const m = db().query('SELECT pn_jid FROM lid_map WHERE lid = ?').get(base) as { pn_jid: string } | null
		if (m) out.add(m.pn_jid)
	} else if (base.endsWith('@s.whatsapp.net')) {
		for (const r of db().query('SELECT lid FROM lid_map WHERE pn_jid = ?').all(base) as { lid: string }[]) out.add(r.lid)
		for (const r of db().query('SELECT jid, lid FROM contacts WHERE phone = ?').all(base.split('@')[0]!) as { jid: string; lid: string | null }[]) {
			out.add(r.jid)
			if (r.lid) out.add(r.lid)
		}
	}
	return [...out]
}

/** The chat jid under which messages for this chat are actually stored (handles PN vs LID DMs). */
export function storedChatJid(jid: string): string {
	const vs = jidVariants(jid)
	if (vs.length === 1) return vs[0]!
	let best = vs[0]!
	let bestN = -1
	const q = db().query('SELECT COUNT(*) AS c FROM messages WHERE chat_jid = ?')
	for (const v of vs) {
		const c = (q.get(v) as { c: number }).c
		if (c > bestN) {
			best = v
			bestN = c
		}
	}
	return best
}

/** Sender jid as stored in messages for this person within a chat. */
export function storedSenderJid(chatJid: string, personJid: string): string {
	const vs = jidVariants(personJid)
	if (vs.length === 1) return vs[0]!
	const q = db().query('SELECT COUNT(*) AS c FROM messages WHERE chat_jid = ? AND sender_jid = ?')
	for (const v of vs) if ((q.get(chatJid, v) as { c: number }).c > 0) return v
	return vs[0]!
}

// ---------------------------------------------------------------- time & paging

export function parseFrom(s: string | undefined): number | undefined {
	return s === undefined || s === '' ? undefined : parseTimeInput(s)
}
export function parseTo(s: string | undefined): number | undefined {
	return s === undefined || s === '' ? undefined : parseTimeInput(s, { endOfDay: true })
}

export const clamp = (n: number | undefined, def: number, max: number) => Math.min(Math.max(Math.floor(n ?? def), 1), max)

export function encodeCursor(ts: number, id: number): string {
	return `${ts}:${id}`
}
export function decodeCursor(c: string | undefined): { ts: number; id: number } | null {
	if (!c) return null
	const m = /^(\d+):(\d+)$/.exec(c)
	if (!m) throw new UserError('Invalid cursor. Pass the next_cursor value returned by the previous call unchanged.')
	return { ts: Number(m[1]), id: Number(m[2]) }
}

export const TIME_HELP = 'Times accept "today", "yesterday", "2026-11-20", "2026-11-20 14:00", ISO 8601, unix seconds, or relative like "24h", "7d", "2w" (ago).'

// ---------------------------------------------------------------- message queries

export interface MessageQuery {
	chatJids?: string[]
	fromTs?: number
	toTs?: number
	senderJids?: string[]
	type?: string
	text?: string // substring filter (LIKE)
	fts?: string // FTS5 MATCH expression (already escaped)
	limit: number
	order: 'asc' | 'desc'
	cursor?: string
	includeDeleted?: boolean
}

export interface MessageQueryRow extends MessageRow {
	rowid: number
	_snippet?: string
}

const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => '\\' + c)

export function queryMessages(q: MessageQuery): { rows: MessageQueryRow[]; next_cursor: string | null } {
	const where: string[] = []
	const params: (string | number)[] = []
	const ph = (n: number) => Array(n).fill('?').join(',')
	if (q.chatJids?.length) {
		where.push(`m.chat_jid IN (${ph(q.chatJids.length)})`)
		params.push(...q.chatJids)
	}
	if (q.fromTs !== undefined) (where.push('m.timestamp >= ?'), params.push(q.fromTs))
	if (q.toTs !== undefined) (where.push('m.timestamp <= ?'), params.push(q.toTs))
	if (q.senderJids?.length) {
		where.push(`m.sender_jid IN (${ph(q.senderJids.length)})`)
		params.push(...q.senderJids)
	}
	if (q.type) (where.push('m.type = ?'), params.push(q.type))
	if (q.text) (where.push("m.text LIKE ? ESCAPE '\\'"), params.push(`%${likeEscape(q.text)}%`))
	if (!q.includeDeleted) where.push('m.deleted = 0')
	const cur = decodeCursor(q.cursor)
	const cmp = q.order === 'asc' ? '>' : '<'
	if (cur) (where.push(`(m.timestamp, m.rowid) ${cmp} (?, ?)`), params.push(cur.ts, cur.id))
	const dir = q.order === 'asc' ? 'ASC' : 'DESC'
	let from = 'messages m'
	let select = 'm.rowid AS rowid, m.*'
	const head: (string | number)[] = []
	if (q.fts) {
		from = 'messages_fts f JOIN messages m ON m.rowid = f.rowid'
		select += ", snippet(messages_fts, 0, '[', ']', '…', 12) AS _snippet"
		where.unshift('messages_fts MATCH ?')
		head.push(q.fts)
	}
	const sql = `SELECT ${select} FROM ${from} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY m.timestamp ${dir}, m.rowid ${dir} LIMIT ${q.limit + 1}`
	let rows: MessageQueryRow[]
	try {
		rows = db().query(sql).all(...head, ...params) as MessageQueryRow[]
	} catch (e) {
		if (q.fts) throw new UserError(`Search query could not be understood: ${(e as Error).message}`)
		throw e
	}
	let next: string | null = null
	if (rows.length > q.limit) {
		rows = rows.slice(0, q.limit)
		const last = rows[rows.length - 1]!
		next = encodeCursor(last.timestamp, last.rowid)
	}
	return { rows, next_cursor: next }
}

/** Turn free text into a safe FTS5 expression: every word quoted (AND), last word a prefix match. */
export function ftsEscape(query: string): string {
	const terms = query
		.replace(/"/g, ' ')
		.split(/\s+/)
		.map((t) => t.trim())
		.filter(Boolean)
	if (!terms.length) throw new UserError('Search query is empty.')
	return terms.map((t, i) => `"${t}"${i === terms.length - 1 ? '*' : ''}`).join(' ')
}

export const ago = (ms: number) => new Date(ms).toISOString()
