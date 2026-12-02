import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { SubscribeRequestSchema, UnsubscribeRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { bus } from '../../events.ts'
import { childLogger } from '../../logger.ts'
import { buildStatus } from './connection.ts'
import { listMentions } from './mentions.ts'
import { db } from '../../db/index.ts'
import { describeChat, formatTime } from '../../resolve/index.ts'
import type { ChatRow } from '../../types.ts'

const log = childLogger('mcp-res')

export const RESOURCE_STATUS = 'whatsapp://status'
export const RESOURCE_MENTIONS = 'whatsapp://mentions/unread'
export const RESOURCE_CHATS = 'whatsapp://chats'

function recentChats(n: number) {
	const rows = db().query("SELECT * FROM chats WHERE type != 'status' ORDER BY COALESCE(last_message_at, 0) DESC LIMIT ?").all(n) as ChatRow[]
	return rows.map((c) => ({ ...describeChat(c.jid), unread_count: c.unread_count, last_activity: c.last_message_at ? formatTime(c.last_message_at) : null }))
}

export function registerResourcesAndPrompts(server: McpServer) {
	const json = (uri: URL, data: unknown) => ({ contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(data) }] })

	server.registerResource('status', RESOURCE_STATUS, { title: 'WhatsApp connection status', description: 'Connection state, linked account and counts.', mimeType: 'application/json' }, async (uri) => json(uri, await buildStatus()))
	server.registerResource('unread_mentions', RESOURCE_MENTIONS, { title: 'Unread mentions', description: 'Unread @mentions/replies/keyword hits (latest 50).', mimeType: 'application/json' }, (uri) =>
		json(uri, listMentions({ unreadOnly: true, limit: 50 }))
	)
	server.registerResource('chats', RESOURCE_CHATS, { title: 'Recent chats', description: '50 most recently active chats.', mimeType: 'application/json' }, (uri) => json(uri, { chats: recentChats(50) }))

	// subscriptions + change notifications
	const subscribed = new Set<string>()
	server.server.setRequestHandler(SubscribeRequestSchema, async (req) => {
		subscribed.add(req.params.uri)
		return {}
	})
	server.server.setRequestHandler(UnsubscribeRequestSchema, async (req) => {
		subscribed.delete(req.params.uri)
		return {}
	})
	const notify = (uri: string) => {
		if (!subscribed.has(uri)) return
		server.server.sendResourceUpdated({ uri }).catch((e) => log.debug({ err: e }, 'sendResourceUpdated failed'))
	}
	const offs = [
		bus.on('mention', () => notify(RESOURCE_MENTIONS)),
		bus.on('connection.update', () => notify(RESOURCE_STATUS)),
		bus.on('message.received', () => notify(RESOURCE_CHATS))
	]
	const prev = server.server.onclose
	server.server.onclose = () => {
		for (const off of offs) off()
		prev?.()
	}

	server.registerPrompt(
		'daily_digest',
		{
			title: 'Daily digest of a chat',
			description: 'Summarize one chat for a given day: key points, decisions, action items.',
			argsSchema: { chat: z.string().describe('Chat, group or person name/number.'), date: z.string().optional().describe('Day to summarize, e.g. "2026-12-01" (default: today).') }
		},
		({ chat, date }) => ({
			messages: [
				{
					role: 'user' as const,
					content: {
						type: 'text' as const,
						text: `Create a digest of the WhatsApp chat "${chat}" for ${date ?? 'today'}.\n1. Call wa_get_messages with chat="${chat}", from="${date ?? 'today'}", to="${date ?? 'today'}", format="transcript" (if the name is ambiguous, call wa_resolve and ask me).\n2. Summarize the main topics, decisions made, open questions and action items (who/what/when). Mention anything where I was @mentioned (wa_get_mentions with chat="${chat}" if useful).\n3. Keep it concise and refer to people by name.`
					}
				}
			]
		})
	)

	server.registerPrompt(
		'catch_up',
		{
			title: 'Catch up on WhatsApp',
			description: 'Review unread mentions and active chats since a point in time.',
			argsSchema: { since: z.string().optional().describe('Start time, e.g. "24h", "yesterday", "2026-12-01 09:00" (default 24h).') }
		},
		({ since }) => ({
			messages: [
				{
					role: 'user' as const,
					content: {
						type: 'text' as const,
						text: `Catch me up on WhatsApp since ${since ?? '24h'}.\n1. wa_status to confirm the connection is open.\n2. wa_get_mentions (unread_only=true, since="${since ?? '24h'}") -- list what needs my attention first, with who/where/what.\n3. wa_list_chats (unread_only=true) and, for the busiest few, wa_get_messages with format="transcript" and from="${since ?? '24h'}" to summarize.\n4. Suggest replies or follow-ups but do NOT send anything without my confirmation. Offer to wa_mark_mentions_read afterwards.`
					}
				}
			]
		})
	)
}
