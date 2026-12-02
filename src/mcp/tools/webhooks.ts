import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { db } from '../../db/index.ts'
import { WEBHOOK_EVENT_NAMES } from '../../events.ts'
import { createRule, deleteRule, listRules, updateRule } from '../../rules/index.ts'
import { type RuleConfig, UserError, type WebhookRow } from '../../types.ts'
import { createWebhook, deleteWebhook, listDeliveries, listWebhooks, retryDelivery, testWebhook, updateWebhook } from '../../webhooks/index.ts'
import { defineTool, resolveChat, resolvePerson, storedChatJid } from '../util.ts'

const EVENTS = WEBHOOK_EVENT_NAMES.join(', ')
const idOrName = z.union([z.string(), z.number()])

const SIGNATURE_NOTE =
	'Each delivery is a POST with JSON body {event, data, ...}. Verify authenticity: header X-WA-MCP-Signature is "sha256=<hex>" (HMAC-SHA256 with this secret over "<X-WA-MCP-Timestamp>.<raw body>"); reject old timestamps. The secret is shown only now.'

function truncate(s: string, n: number) {
	return s.length > n ? s.slice(0, n) + `… (+${s.length - n} chars)` : s
}

export function registerWebhookTools(server: McpServer) {
	defineTool(
		server,
		'wa_webhook_create',
		{
			title: 'Create webhook',
			description: `Register an HTTP endpoint that receives WhatsApp events (signed JSON POSTs with retries). events: any of ${EVENTS}, or ["*"] (default). The signing secret is returned ONCE -- store it. ${SIGNATURE_NOTE}`,
			input: {
				name: z.string().min(1).describe('Unique name, used to refer to this webhook later.'),
				url: z.string().url(),
				events: z.array(z.string()).optional(),
				secret: z.string().min(8).optional().describe('Custom signing secret (random if omitted).')
			}
		},
		({ name, url, events, secret }) => {
			const w = createWebhook({ name, url, events, secret })
			return { ...w, note: SIGNATURE_NOTE }
		}
	)

	defineTool(server, 'wa_webhook_list', { title: 'List webhooks', description: 'List webhooks with their URL, subscribed events, enabled flag and secret preview.', input: {}, hints: { readOnly: true } }, () => ({ webhooks: listWebhooks() }))

	defineTool(
		server,
		'wa_webhook_update',
		{
			title: 'Update webhook',
			description: 'Change a webhook (by name or id): rename, new URL, events, enable/disable, or rotate_secret (returns the new secret once).',
			input: {
				webhook: idOrName,
				name: z.string().optional(),
				url: z.string().url().optional(),
				events: z.array(z.string()).optional(),
				enabled: z.boolean().optional(),
				rotate_secret: z.boolean().optional()
			},
			hints: { idempotent: true }
		},
		({ webhook, ...patch }) => updateWebhook(webhook, patch)
	)

	defineTool(
		server,
		'wa_webhook_delete',
		{ title: 'Delete webhook', description: 'DESTRUCTIVE: delete a webhook (by name or id) together with its delivery history and any rules/schedules that depend on it.', input: { webhook: idOrName }, hints: { destructive: true, idempotent: true } },
		({ webhook }) => {
			if (!deleteWebhook(webhook)) throw new UserError(`Webhook "${webhook}" not found. Use wa_webhook_list.`)
			return { deleted: webhook }
		}
	)

	defineTool(
		server,
		'wa_webhook_test',
		{ title: 'Test webhook', description: 'Send a test event to a webhook right now and report the HTTP result.', input: { webhook: idOrName }, hints: { openWorld: true } },
		async ({ webhook }) => ({ webhook, result: await testWebhook(webhook) })
	)

	defineTool(
		server,
		'wa_webhook_deliveries',
		{
			title: 'Webhook deliveries',
			description: 'Recent webhook delivery attempts (newest first) with status (pending|success|failed), attempts and error; payload truncated. Filter by webhook and status.',
			input: {
				webhook: idOrName.optional(),
				status: z.enum(['pending', 'success', 'failed']).optional(),
				limit: z.number().int().min(1).max(200).default(20)
			},
			hints: { readOnly: true }
		},
		({ webhook, status, limit }) => {
			const names = new Map((db().query('SELECT id, name FROM webhooks').all() as Pick<WebhookRow, 'id' | 'name'>[]).map((w) => [w.id, w.name]))
			const rows = listDeliveries({ webhook, status, limit })
			return {
				count: rows.length,
				deliveries: rows.map((d) => ({
					id: d.id,
					webhook: names.get(d.webhook_id) ?? d.webhook_id,
					event: d.event,
					status: d.status,
					attempts: d.attempts,
					last_status_code: d.last_status_code,
					last_error: d.last_error,
					created: new Date(d.created_at).toISOString(),
					delivered: d.delivered_at ? new Date(d.delivered_at).toISOString() : null,
					payload: truncate(d.payload, 400)
				}))
			}
		}
	)

	defineTool(
		server,
		'wa_webhook_retry',
		{ title: 'Retry delivery', description: 'Re-queue a failed or pending webhook delivery (by delivery_id from wa_webhook_deliveries) for immediate retry.', input: { delivery_id: z.number().int() }, hints: { openWorld: true, idempotent: true } },
		({ delivery_id }) => {
			retryDelivery(delivery_id)
			return { requeued: delivery_id }
		}
	)

	// ---------------- rules ----------------
	defineTool(
		server,
		'wa_rule_create',
		{
			title: 'Create rule',
			description:
				'Create an automation rule: when a message matches, a "rule.matched" event is sent to a webhook. trigger: mention (you are @mentioned), reply (someone replies to you), keyword (needs keywords), sender (needs senders), any_message. Optional restrictions: chats (groups/people by name), senders (people), include_from_me, groups_only, dms_only. `webhook` = webhook name or id (create one with wa_webhook_create first).',
			input: {
				name: z.string().min(1),
				trigger: z.enum(['mention', 'reply', 'keyword', 'sender', 'any_message']),
				chats: z.array(z.string()).optional().describe('Only these chats (group names, people, aliases).'),
				senders: z.array(z.string()).optional().describe('Only messages from these people.'),
				keywords: z.array(z.string()).optional(),
				include_from_me: z.boolean().optional(),
				groups_only: z.boolean().optional(),
				dms_only: z.boolean().optional(),
				webhook: idOrName
			}
		},
		({ name, trigger, chats, senders, keywords, include_from_me, groups_only, dms_only, webhook }) => {
			const config: RuleConfig = {
				chats: chats?.map((c) => storedChatJid(resolveChat(c).jid)),
				senders: senders?.map((s) => resolvePerson(s).jid),
				keywords,
				include_from_me,
				groups_only,
				dms_only
			}
			return createRule({ name, trigger, config, webhook })
		}
	)

	defineTool(server, 'wa_rule_list', { title: 'List rules', description: 'List automation rules with trigger, restrictions, target webhook and enabled flag.', input: {}, hints: { readOnly: true } }, () => ({ rules: listRules() }))

	defineTool(
		server,
		'wa_rule_update',
		{
			title: 'Update rule',
			description: 'Change a rule (by name or id): enable/disable, replace its chats/senders/keywords/options (only the fields you pass), or point it to another webhook.',
			input: {
				rule: idOrName,
				enabled: z.boolean().optional(),
				chats: z.array(z.string()).optional(),
				senders: z.array(z.string()).optional(),
				keywords: z.array(z.string()).optional(),
				include_from_me: z.boolean().optional(),
				groups_only: z.boolean().optional(),
				dms_only: z.boolean().optional(),
				webhook: idOrName.optional()
			},
			hints: { idempotent: true }
		},
		({ rule, enabled, chats, senders, keywords, include_from_me, groups_only, dms_only, webhook }) => {
			const key = String(rule).trim()
			const cur = listRules().find((r) => String(r.id) === key || r.name.toLowerCase() === key.toLowerCase())
			if (!cur) throw new UserError(`Rule "${rule}" not found. Use wa_rule_list.`)
			const touched = chats !== undefined || senders !== undefined || keywords !== undefined || include_from_me !== undefined || groups_only !== undefined || dms_only !== undefined
			let config: RuleConfig | undefined
			if (touched) {
				config = {
					chats: chats ? chats.map((c) => storedChatJid(resolveChat(c).jid)) : cur.chats.map((c) => c.id),
					senders: senders ? senders.map((s) => resolvePerson(s).jid) : cur.senders.map((s) => s.id),
					keywords: keywords ?? cur.keywords,
					include_from_me: include_from_me ?? cur.options.include_from_me,
					groups_only: groups_only ?? cur.options.groups_only,
					dms_only: dms_only ?? cur.options.dms_only
				}
			}
			return updateRule(cur.id, { enabled, config, webhook })
		}
	)

	defineTool(
		server,
		'wa_rule_delete',
		{ title: 'Delete rule', description: 'DESTRUCTIVE: delete a rule (by name or id).', input: { rule: idOrName }, hints: { destructive: true, idempotent: true } },
		({ rule }) => {
			if (!deleteRule(rule)) throw new UserError(`Rule "${rule}" not found. Use wa_rule_list.`)
			return { deleted: rule }
		}
	)

}
