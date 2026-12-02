import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import {
	ANALYSIS_TYPES,
	type AnalysisType,
	analyzeMessages,
	chatStats,
	createSchedule,
	deleteSchedule,
	getAnalysis,
	listAnalyses,
	listSchedules,
	runScheduleNow
} from '../../ai/index.ts'
import { db } from '../../db/index.ts'
import { describeChat, describePerson, formatTime } from '../../resolve/index.ts'
import { type AnalysisRow, type ScheduleRow, UserError } from '../../types.ts'
import { TIME_HELP, defineTool, parseFrom, parseTo, resolveChat, resolvePerson, storedChatJid, storedSenderJid } from '../util.ts'

const idOrName = z.union([z.string(), z.number()])
const nowSec = () => Math.floor(Date.now() / 1000)

function analysisView(a: AnalysisRow, withResult = true) {
	let result: unknown = a.result
	try {
		result = JSON.parse(a.result)
	} catch {}
	return {
		id: a.id,
		chat: describeChat(a.chat_jid),
		from: formatTime(a.from_ts),
		to: formatTime(a.to_ts),
		type: a.type,
		prompt: a.prompt,
		provider: a.provider,
		message_count: a.message_count,
		created: new Date(a.created_at).toISOString(),
		...(withResult ? { result } : {})
	}
}

function scheduleView(s: ScheduleRow) {
	const wh = s.webhook_id ? (db().query('SELECT name FROM webhooks WHERE id = ?').get(s.webhook_id) as { name: string } | null) : null
	return {
		id: s.id,
		name: s.name,
		cron: s.cron,
		chat: describeChat(s.chat_jid),
		type: s.type,
		prompt: s.prompt,
		range_hours: s.range_hours,
		webhook: wh?.name ?? null,
		enabled: !!s.enabled,
		last_run: s.last_run_at ? new Date(s.last_run_at).toISOString() : null
	}
}

export function registerAiTools(server: McpServer) {
	defineTool(
		server,
		'wa_analyze_messages',
		{
			title: 'Analyze conversation',
			description:
				`Analyze a chat over a time range. type: ${ANALYSIS_TYPES.join(' | ')} ('custom' needs prompt; for other types prompt adds instructions). ${TIME_HELP} Default range: last 24h. ` +
				"provider 'codex' runs the local Codex CLI and returns the structured result (saved; see wa_get_analysis). provider 'client' (also the fallback if Codex is unavailable) returns the formatted transcript plus instructions -- YOU, the calling AI, should then analyze the transcript yourself. Omit provider to use the configured default.",
			input: {
				chat: z.string(),
				from: z.string().default('24h'),
				to: z.string().optional(),
				type: z.enum(ANALYSIS_TYPES).default('summary'),
				prompt: z.string().optional(),
				sender: z.string().optional().describe('Only analyze messages from this person.'),
				provider: z.enum(['codex', 'client']).optional()
			},
			hints: { readOnly: false, openWorld: true }
		},
		async ({ chat, from, to, type, prompt, sender, provider }) => {
			const ent = resolveChat(chat)
			const cj = storedChatJid(ent.jid)
			const out = await analyzeMessages({
				chatJid: cj,
				fromTs: parseFrom(from) ?? nowSec() - 86400,
				toTs: parseTo(to) ?? nowSec(),
				type: type as AnalysisType,
				prompt,
				senderJid: sender ? storedSenderJid(cj, resolvePerson(sender).jid) : undefined,
				provider
			})
			return out
		}
	)

	defineTool(
		server,
		'wa_get_analysis',
		{ title: 'Get saved analysis', description: 'Fetch a previously saved analysis (from wa_analyze_messages with the codex provider, or a schedule) by id.', input: { id: z.number().int() }, hints: { readOnly: true } },
		({ id }) => {
			const a = getAnalysis(id)
			if (!a) throw new UserError(`Analysis ${id} not found. Use wa_list_analyses.`)
			return analysisView(a)
		}
	)

	defineTool(
		server,
		'wa_list_analyses',
		{
			title: 'List saved analyses',
			description: 'List saved analyses (newest first), optionally for one chat. Results are omitted; fetch one with wa_get_analysis.',
			input: { chat: z.string().optional(), limit: z.number().int().min(1).max(100).default(20) },
			hints: { readOnly: true }
		},
		({ chat, limit }) => {
			const rows = listAnalyses({ chatJid: chat ? storedChatJid(resolveChat(chat).jid) : undefined, limit })
			return { count: rows.length, analyses: rows.map((a) => analysisView(a, false)) }
		}
	)

	defineTool(
		server,
		'wa_chat_stats',
		{
			title: 'Chat statistics',
			description: `Message statistics for a chat over a range: total, messages per participant, per day, per type, busiest hour. ${TIME_HELP} Default range: last 7 days.`,
			input: { chat: z.string(), from: z.string().default('7d'), to: z.string().optional() },
			hints: { readOnly: true }
		},
		({ chat, from, to }) => {
			const ent = resolveChat(chat)
			const fromTs = parseFrom(from) ?? nowSec() - 7 * 86400
			const toTs = parseTo(to) ?? nowSec()
			const s = chatStats(storedChatJid(ent.jid), fromTs, toTs)
			return {
				chat: describeChat(ent.jid),
				range: { from: formatTime(fromTs), to: formatTime(toTs) },
				message_count: s.message_count,
				participants: s.participants.map((p) => ({ ...(p.jid === 'unknown' ? { name: 'Unknown', number: null, id: '' } : describePerson(p.jid)), messages: p.count })),
				by_day: s.by_day,
				by_type: s.by_type,
				busiest_hour: s.busiest_hour
			}
		}
	)

	defineTool(
		server,
		'wa_schedule_create',
		{
			title: 'Schedule recurring analysis',
			description:
				'Run an analysis on a cron schedule (e.g. "0 9 * * *" daily at 9:00 in the configured timezone) for a chat over the last range_hours. The result is delivered as an "analysis.completed" webhook event (to `webhook` if given, else all subscribed webhooks) and saved. Uses the Codex provider.',
			input: {
				name: z.string().min(1),
				cron: z.string().min(1).describe('5-field cron expression.'),
				chat: z.string(),
				type: z.enum(ANALYSIS_TYPES).default('summary'),
				prompt: z.string().optional(),
				range_hours: z.number().positive().max(24 * 90).default(24),
				webhook: idOrName.optional()
			}
		},
		({ name, cron, chat, type, prompt, range_hours, webhook }) =>
			scheduleView(createSchedule({ name, cron, chatJid: storedChatJid(resolveChat(chat).jid), type: type as AnalysisType, prompt, rangeHours: range_hours, webhook }))
	)

	defineTool(server, 'wa_schedule_list', { title: 'List schedules', description: 'List scheduled analyses.', input: {}, hints: { readOnly: true } }, () => ({ schedules: listSchedules().map(scheduleView) }))

	defineTool(
		server,
		'wa_schedule_delete',
		{ title: 'Delete schedule', description: 'DESTRUCTIVE: delete a scheduled analysis (by name or id).', input: { schedule: idOrName }, hints: { destructive: true, idempotent: true } },
		({ schedule }) => {
			if (!deleteSchedule(schedule)) throw new UserError(`Schedule "${schedule}" not found. Use wa_schedule_list.`)
			return { deleted: schedule }
		}
	)

	defineTool(
		server,
		'wa_schedule_run',
		{ title: 'Run schedule now', description: 'Run a scheduled analysis immediately (by name or id); the result is also delivered via its webhook.', input: { schedule: idOrName }, hints: { openWorld: true } },
		({ schedule }) => runScheduleNow(schedule)
	)
}
