import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import {
	ANALYSIS_TYPES,
	type AnalysisType,
	aiConfig,
	analyzeMessages,
	analyzeMyTasks,
	checkWebhook,
	notifyAnalysis,
	cancelCodexLogin,
	chatStats,
	codexLoginState,
	codexLogout,
	codexStatus,
	invalidateCodexStatus,
	listCodexModels,
	startCodexLogin,
	updateAiConfig,
	createSchedule,
	deleteSchedule,
	getAnalysis,
	listAnalyses,
	listSchedules,
	parseDuration,
	nextRun,
	updateSchedule,
	ALL_CHATS,
	formatDuration,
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
		schedule: a.schedule_id ? ((db().query('SELECT name FROM schedules WHERE id = ?').get(a.schedule_id) as { name: string } | null)?.name ?? `#${a.schedule_id} (deleted)`) : null,
		created: new Date(a.created_at).toISOString(),
		...(withResult ? { result } : {})
	}
}

function scheduleView(s: ScheduleRow) {
	const wh = s.webhook_id ? (db().query('SELECT name FROM webhooks WHERE id = ?').get(s.webhook_id) as { name: string } | null) : null
	const next = nextRun(s)
	const runs = (db().query('SELECT COUNT(*) AS n FROM analyses WHERE schedule_id = ?').get(s.id) as { n: number }).n
	return {
		id: s.id,
		name: s.name,
		when: s.every_sec ? `every ${formatDuration(s.every_sec)}` : `cron "${s.cron}"`,
		chat: s.chat_jid === ALL_CHATS ? 'all relevant chats' : describeChat(s.chat_jid),
		type: s.type,
		prompt: s.prompt,
		window: s.since_last ? `since previous run (first run: last ${formatDuration(Math.round(s.range_hours * 3600))})` : `last ${formatDuration(Math.round(s.range_hours * 3600))}`,
		skip_when_no_messages: !!s.skip_empty,
		webhook: wh?.name ?? null,
		enabled: !!s.enabled,
		next_run: next ? next.toISOString() : null,
		last_run: s.last_run_at ? new Date(s.last_run_at).toISOString() : null,
		last_status: s.last_status,
		saved_results: runs
	}
}

export function registerAiTools(server: McpServer) {
	defineTool(
		server,
		'wa_analyze_messages',
		{
			title: 'Analyze conversation',
			description:
				`Analyze a chat over a time range. type: ${ANALYSIS_TYPES.join(' | ')} ('custom' needs prompt; for other types prompt adds instructions). 'my_tasks' = what others are waiting on ME for in this chat (use wa_find_my_tasks to sweep several chats). ${TIME_HELP} Default range: last 24h. ` +
				"provider 'codex' runs the local Codex CLI and returns the structured result (saved; see wa_get_analysis). provider 'client' (also the fallback if Codex is unavailable) returns the formatted transcript plus instructions -- YOU, the calling AI, should then analyze the transcript yourself. Omit provider to use the configured default.",
			input: {
				chat: z.string(),
				from: z.string().default('24h'),
				to: z.string().optional(),
				type: z.enum(ANALYSIS_TYPES).default('summary'),
				prompt: z.string().optional(),
				sender: z.string().optional().describe('Only analyze messages from this person.'),
				provider: z.enum(['codex', 'client']).optional(),
				webhook: idOrName.optional().describe('Send the result to this webhook only (default: every webhook subscribed to analysis.completed)')
			},
			hints: { readOnly: false, openWorld: true }
		},
		async ({ chat, from, to, type, prompt, sender, provider, webhook }) => {
			checkWebhook(webhook)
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
			if (out.provider === 'codex') {
				const sent = notifyAnalysis({ source: 'manual', type, chat: out.chat, range: out.range, message_count: out.message_count, provider: 'codex', analysis_id: out.analysis_id, result: out.result }, webhook)
				return { ...out, webhook_deliveries: sent.length }
			}
			return out
		}
	)

	defineTool(
		server,
		'wa_find_my_tasks',
		{
			title: 'Find what depends on me',
			description:
				`Find tasks, promises, unanswered questions and anything else people are waiting on ME for, across chats. chats: names/numbers of groups or people to check; omit to check the most relevant active chats in the range (ones where I was mentioned or replied to first). Returns open_items (not done) across all chats plus per-chat results. Runs one analysis per chat, so keep the range and max_chats modest. ${TIME_HELP} Default range: last 7 days.`,
			input: {
				chats: z.array(z.string()).optional(),
				from: z.string().default('7d'),
				to: z.string().optional(),
				max_chats: z.number().int().min(1).max(30).default(8),
				prompt: z.string().optional().describe('Extra instructions, e.g. "only work-related" or "include deadlines this week only"'),
				provider: z.enum(['codex', 'client']).optional(),
				webhook: idOrName.optional().describe('Send the result to this webhook only (default: every webhook subscribed to analysis.completed)')
			},
			hints: { readOnly: false, openWorld: true }
		},
		async ({ chats, from, to, max_chats, prompt, provider, webhook }) => {
			checkWebhook(webhook)
			const r = await analyzeMyTasks({
				chatJids: chats?.map(c => storedChatJid(resolveChat(c).jid)),
				fromTs: parseFrom(from) ?? nowSec() - 7 * 86400,
				toTs: parseTo(to) ?? nowSec(),
				maxChats: max_chats,
				prompt,
				provider
			})
			const anyCodex = r.per_chat.some(c => 'items' in c)
			if (!anyCodex) return r
			const sent = notifyAnalysis({ source: 'manual', type: 'my_tasks', range: r.range, result: r }, webhook)
			return { ...r, webhook_deliveries: sent.length }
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
			description: 'List saved analyses (newest first), optionally for one chat and/or one schedule (name or id). Results are omitted; fetch one with wa_get_analysis.',
			input: { chat: z.string().optional(), schedule: idOrName.optional(), limit: z.number().int().min(1).max(100).default(20) },
			hints: { readOnly: true }
		},
		({ chat, schedule, limit }) => {
			let scheduleId: number | undefined
			if (schedule !== undefined) {
				const sc = listSchedules().find(x => x.id === Number(schedule) || x.name.toLowerCase() === String(schedule).toLowerCase())
				if (!sc) throw new UserError(`Schedule "${schedule}" not found. Use wa_schedule_list.`)
				scheduleId = sc.id
			}
			const rows = listAnalyses({ chatJid: chat ? storedChatJid(resolveChat(chat).jid) : undefined, scheduleId, limit })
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

	const timingHelp =
		'How often: `every` = any interval ("15m", "45 minutes", "1h30m", "2h", "1d", "1w"; min 1 minute), OR `cron` = clock times in the configured timezone ("0 9 * * *" daily 09:00, "*/10 9-18 * * 1-5" every 10 min in office hours on weekdays, "0 20 * * 0" Sundays 20:00).'
	const windowHelp =
		'Which messages each run reads: `range` = a fixed look-back ("30m", "6h", "7d"; default: the interval, or 24h for cron), or `since_last` = everything since the previous run (default true for `every` schedules, so nothing is analysed twice).'

	defineTool(
		server,
		'wa_schedule_create',
		{
			title: 'Schedule recurring analysis',
			description:
				`Run any analysis automatically, at any interval. ${timingHelp} ${windowHelp} Every run is saved in the database (see wa_list_analyses with schedule=...) and sent as an "analysis.completed" webhook event (to \`webhook\` if given, else every webhook subscribed to analysis.completed). Runs with no messages are skipped unless skip_empty=false. For type "my_tasks" the chat may be omitted to sweep all relevant chats. Uses Codex.`,
			input: {
				name: z.string().min(1),
				every: z.string().optional().describe('Interval, e.g. "15m", "2h", "1d"'),
				cron: z.string().optional().describe('5-field cron expression (alternative to every)'),
				chat: z.string().optional().describe('Group/person name or number. Omit only for type my_tasks (= all relevant chats).'),
				type: z.enum(ANALYSIS_TYPES).default('summary'),
				prompt: z.string().optional().describe('Required for custom; extra instructions otherwise'),
				range: z.string().optional().describe('Fixed look-back per run, e.g. "1h", "24h", "7d"'),
				since_last: z.boolean().optional(),
				skip_empty: z.boolean().default(true),
				webhook: idOrName.optional()
			}
		},
		({ name, every, cron, chat, type, prompt, range, since_last, skip_empty, webhook }) =>
			scheduleView(
				createSchedule({
					name,
					every,
					cron,
					chatJid: chat ? storedChatJid(resolveChat(chat).jid) : ALL_CHATS,
					type: type as AnalysisType,
					prompt,
					rangeHours: range ? parseDuration(range) / 3600 : undefined,
					sinceLast: since_last,
					skipEmpty: skip_empty,
					webhook
				})
			)
	)

	defineTool(
		server,
		'wa_schedule_update',
		{
			title: 'Change / pause schedule',
			description: `Change a scheduled analysis (by name or id): pause/resume with enabled, or change any of every/cron, chat, type, prompt, range, since_last, skip_empty, webhook (null removes it), name. ${timingHelp}`,
			input: {
				schedule: idOrName,
				enabled: z.boolean().optional(),
				every: z.string().optional(),
				cron: z.string().optional(),
				chat: z.string().optional(),
				type: z.enum(ANALYSIS_TYPES).optional(),
				prompt: z.string().optional(),
				range: z.string().optional(),
				since_last: z.boolean().optional(),
				skip_empty: z.boolean().optional(),
				webhook: idOrName.nullable().optional(),
				name: z.string().optional()
			},
			hints: { idempotent: true }
		},
		({ schedule, enabled, every, cron, chat, type, prompt, range, since_last, skip_empty, webhook, name }) =>
			scheduleView(
				updateSchedule(schedule, {
					enabled,
					every,
					cron,
					chatJid: chat === undefined ? undefined : chat === '*' || /^all( chats)?$/i.test(chat) ? ALL_CHATS : storedChatJid(resolveChat(chat).jid),
					type: type as AnalysisType | undefined,
					prompt,
					rangeHours: range ? parseDuration(range) / 3600 : undefined,
					sinceLast: since_last,
					skipEmpty: skip_empty,
					webhook,
					name
				})
			)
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
		{ title: 'Run schedule now', description: 'Run a scheduled analysis immediately (by name or id); the result is saved and delivered via its webhook. For interval schedules the next run is counted from now.', input: { schedule: idOrName }, hints: { openWorld: true } },
		({ schedule }) => runScheduleNow(schedule)
	)

	// ---------- Codex sign-in & model ----------
	defineTool(
		server,
		'wa_ai_status',
		{ title: 'AI status', description: 'Codex CLI status (installed, signed in), any sign-in in progress, and the AI settings in use (provider, model, reasoning effort).', input: {}, hints: { readOnly: true } },
		async () => {
			invalidateCodexStatus()
			return { codex: await codexStatus(), sign_in: codexLoginState(), ai: aiConfig() }
		}
	)

	defineTool(
		server,
		'wa_codex_login',
		{
			title: 'Sign in to Codex (ChatGPT)',
			description:
				'Start signing in to Codex with a ChatGPT subscription. method "device" (default) returns a link and a one-time code: tell the user to open the link on any device, sign in to ChatGPT and enter the code. method "browser" returns an OAuth link that only works in a browser on the same machine as wa-mcp. Then call wa_ai_status to see when sign-in has completed. cancel=true aborts a pending sign-in.',
			input: { method: z.enum(['device', 'browser']).default('device'), cancel: z.boolean().default(false) },
			hints: { openWorld: true }
		},
		async ({ method, cancel }) => {
			if (cancel) return cancelCodexLogin()
			const s = await startCodexLogin(method)
			return {
				...s,
				instructions:
					method === 'device'
						? `Open ${s.url} , sign in with your ChatGPT account and enter the code ${s.code}. The code expires in 15 minutes.`
						: `Open this link in a browser on the machine running wa-mcp and sign in: ${s.url}`
			}
		}
	)

	defineTool(server, 'wa_codex_logout', { title: 'Sign out of Codex', description: 'Sign the Codex CLI out (runs `codex logout`). AI analysis then falls back to client mode.', input: {}, hints: { destructive: true } }, () => codexLogout())

	defineTool(
		server,
		'wa_ai_models',
		{
			title: 'List AI models',
			description: 'Models available through Codex for the signed-in account, with their reasoning levels, plus the current model and reasoning effort. Change them with wa_set_ai_model.',
			input: { refresh: z.boolean().default(false) },
			hints: { readOnly: true }
		},
		async ({ refresh }) => ({ current: aiConfig(), models: await listCodexModels(refresh) })
	)

	defineTool(
		server,
		'wa_set_ai_model',
		{
			title: 'Set AI model',
			description: 'Choose the Codex model and/or reasoning effort used for AI analysis. Pass null to go back to the Codex default. Use wa_ai_models to see valid values.',
			input: {
				model: z.string().min(1).nullable().optional().describe('model slug, e.g. from wa_ai_models; null = Codex default'),
				reasoning_effort: z.string().regex(/^[a-z]+$/).nullable().optional().describe('e.g. low, medium, high; null = model default'),
				provider: z.enum(['codex', 'client']).optional().describe('codex = analyse with Codex; client = return transcripts to the MCP client')
			},
			hints: { idempotent: true }
		},
		({ model, reasoning_effort, provider }) => updateAiConfig({ model, reasoning_effort, provider })
	)
}
