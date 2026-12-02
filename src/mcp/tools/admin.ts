import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { paths } from '../../config.ts'
import { describeChat, formatTranscript, toMessageView } from '../../resolve/index.ts'
import { type Settings, getAllSettings, setSetting } from '../../settings.ts'
import { UserError } from '../../types.ts'
import { TIME_HELP, defineTool, jidVariants, parseFrom, parseTo, queryMessages, resolveChat } from '../util.ts'

const validTz = (s: string) => {
	try {
		new Intl.DateTimeFormat('en-US', { timeZone: s })
		return true
	} catch {
		return false
	}
}

const SettingsPatch = z
	.object({
		default_country_code: z.string().regex(/^\+?\d{1,4}$/, 'digits only, e.g. "91"').nullable(),
		timezone: z.string().refine(validTz, 'must be a valid IANA timezone like "Asia/Kolkata"').nullable(),
		media_auto_download: z
			.object({ image: z.boolean(), video: z.boolean(), audio: z.boolean(), document: z.boolean(), sticker: z.boolean() })
			.partial()
			.strict(),
		media_max_mb: z.number().positive().max(2000),
		retention_days: z.number().int().min(0).max(36500),
		store_raw: z.boolean(),
		mention_keywords: z.array(z.string().min(1)),
		ai_provider: z.enum(['codex', 'client']),
		ai_model: z.string().min(1).nullable(),
		ai_reasoning_effort: z.string().regex(/^[a-z]+$/, 'e.g. "low", "medium", "high"').nullable(),
		codex_path: z.string().min(1).nullable(),
		send_rate_per_minute: z.number().int().min(1).max(120),
		fuzzy_send: z.boolean()
	})
	.partial()
	.strict()

export function applySettings(patch: Record<string, unknown>): Settings {
	const parsed = SettingsPatch.safeParse(patch)
	if (!parsed.success) {
		const issues = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')
		throw new UserError(`Invalid settings: ${issues}. Valid keys: ${Object.keys(SettingsPatch.shape).join(', ')}.`)
	}
	const v = parsed.data as Record<string, unknown>
	if (!Object.keys(v).length) throw new UserError('No settings provided.')
	const current = getAllSettings()
	for (const [k, val] of Object.entries(v)) {
		let value = val
		if (k === 'media_auto_download') value = { ...current.media_auto_download, ...(val as object) }
		if (k === 'default_country_code' && typeof val === 'string') value = val.replace(/\D/g, '')
		setSetting(k as keyof Settings, value as never)
	}
	return getAllSettings()
}

const csv = (s: unknown) => {
	const t = s === null || s === undefined ? '' : String(s)
	return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t
}

export function registerAdminTools(server: McpServer) {
	defineTool(server, 'wa_get_settings', { title: 'Get settings', description: 'Show all wa-mcp settings (default country code, timezone, media auto-download, retention, mention keywords, AI provider/model, send rate limit, fuzzy_send, ...).', input: {}, hints: { readOnly: true } }, () => getAllSettings())

	defineTool(
		server,
		'wa_update_settings',
		{
			title: 'Update settings',
			description:
				'Change settings; pass only the keys to change in `settings`. Keys: default_country_code ("91" or null), timezone (IANA e.g. "Asia/Kolkata" or null), media_auto_download ({image,video,audio,document,sticker}: booleans, merged), media_max_mb, retention_days (0 = keep forever), store_raw, mention_keywords (string[]), ai_provider (codex|client), ai_model (see wa_ai_models), ai_reasoning_effort (low|medium|high|... or null), codex_path, send_rate_per_minute (1-120), fuzzy_send (allow partial name matches when sending). Returns the full settings after the change.',
			input: { settings: z.record(z.string(), z.unknown()).describe('Partial settings object, e.g. {"timezone":"Asia/Kolkata","mention_keywords":["sam"]}') },
			hints: { idempotent: true }
		},
		({ settings }) => applySettings(settings)
	)

	defineTool(
		server,
		'wa_export_chat',
		{
			title: 'Export chat',
			description: `Export a chat's stored messages to a file on this machine (under the wa-mcp data folder, exports/). format: json | csv | txt (readable transcript). ${TIME_HELP} Returns file path and message count.`,
			input: {
				chat: z.string(),
				from: z.string().optional(),
				to: z.string().optional(),
				format: z.enum(['json', 'csv', 'txt']).default('txt')
			},
			hints: { readOnly: false }
		},
		async ({ chat, from, to, format }) => {
			const ent = resolveChat(chat)
			const { rows } = queryMessages({ chatJids: jidVariants(ent.jid), fromTs: parseFrom(from), toTs: parseTo(to), limit: 200_000, order: 'asc', includeDeleted: true })
			const name = describeChat(ent.jid).name
			let body: string
			if (format === 'json') body = JSON.stringify(rows.map((r) => toMessageView(r, { reactions: true })), null, 1)
			else if (format === 'csv') {
				const lines = ['time,sender,number,type,text']
				for (const r of rows) {
					const v = toMessageView(r)
					lines.push([v.time, v.sender.name, v.sender.number, v.type, v.text].map(csv).join(','))
				}
				body = lines.join('\n')
			} else body = formatTranscript(rows)
			const dir = join(paths().dataDir, 'exports')
			mkdirSync(dir, { recursive: true })
			const safe = name.replace(/[^\p{L}\p{N}._-]+/gu, '_').slice(0, 60) || 'chat'
			const path = join(dir, `${safe}-${new Date().toISOString().replace(/[:.]/g, '-')}.${format}`)
			await Bun.write(path, body)
			return { path, count: rows.length, format, chat: name }
		}
	)
}
