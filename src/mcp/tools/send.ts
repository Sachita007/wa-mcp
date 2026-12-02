import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { describeChat, describePerson, formatTime, phoneFromJid } from '../../resolve/index.ts'
import { UserError } from '../../types.ts'
import * as act from '../../wa/actions.ts'
import { defineTool, resolveChat, resolvePerson, storedChatJid } from '../util.ts'

const TARGET = 'Who to send to: a phone number with country code ("+91 98765 43210"), a contact name, a group name, or an alias. Names must match exactly or uniquely; if ambiguous you get candidates back -- ask the user.'

function sentView(r: act.SentRef) {
	return { sent: true, message_id: r.id, chat: describeChat(r.chat_jid), time: formatTime(r.timestamp) }
}

/** Resolve a (chat, message_id) pair target; keep the stored chat jid when messages are under a LID. */
function msgChat(chat: string) {
	const ent = resolveChat(chat, true)
	return { ent, jid: storedChatJid(ent.jid) }
}

export function registerSendTools(server: McpServer) {
	const sendHints = { openWorld: true }

	defineTool(
		server,
		'wa_send_text',
		{
			title: 'Send text message',
			description:
				'Send a WhatsApp text message to a person or group. IMPORTANT: this really sends. Confirm recipient and text with the user when there is any doubt. `reply_to` = message_id to quote. `mention` = people to @mention in a group (names/numbers); their "@<number>" tokens are appended to the text if not already present so WhatsApp renders them.',
			input: {
				target: z.string().describe(TARGET),
				text: z.string().min(1).max(60000),
				reply_to: z.string().optional().describe('message_id of the message to reply to.'),
				mention: z.array(z.string()).optional().describe('People to @mention (names/numbers).')
			},
			hints: sendHints
		},
		async ({ target, text, reply_to, mention }) => {
			const ent = resolveChat(target, true)
			let body = text
			const jids: string[] = []
			const mentioned: unknown[] = []
			for (const m of mention ?? []) {
				const p = resolvePerson(m, true)
				const digits = phoneFromJid(p.jid) ?? p.jid.split('@')[0]!.split(':')[0]!
				if (!body.includes(`@${digits}`)) body += ` @${digits}`
				jids.push(p.jid)
				mentioned.push(describePerson(p.jid))
			}
			const r = await act.sendText(storedChatJid(ent.jid), body, { replyToId: reply_to, mentions: jids.length ? jids : undefined })
			return { ...sentView(r), ...(mentioned.length ? { mentioned } : {}) }
		}
	)

	defineTool(
		server,
		'wa_send_media',
		{
			title: 'Send media',
			description:
				'Send an image, video, audio, voice note, document or sticker. Provide either a local file `path` or a public `url`. `kind` selects how it is sent; `caption` applies to image/video/document; `filename` is shown for documents.',
			input: {
				target: z.string().describe(TARGET),
				kind: z.enum(['image', 'video', 'audio', 'voice', 'document', 'sticker']),
				path: z.string().optional().describe('Absolute path of a local file.'),
				url: z.string().url().optional(),
				caption: z.string().optional(),
				filename: z.string().optional(),
				reply_to: z.string().optional()
			},
			hints: sendHints
		},
		async ({ target, kind, path, url, caption, filename, reply_to }) => {
			const ent = resolveChat(target, true)
			const r = await act.sendMedia(storedChatJid(ent.jid), { kind, path, url, caption, filename, replyToId: reply_to })
			return sentView(r)
		}
	)

	defineTool(
		server,
		'wa_send_location',
		{
			title: 'Send location',
			description: 'Send a map location pin to a person or group.',
			input: {
				target: z.string().describe(TARGET),
				latitude: z.number().min(-90).max(90),
				longitude: z.number().min(-180).max(180),
				name: z.string().optional(),
				address: z.string().optional()
			},
			hints: sendHints
		},
		async ({ target, latitude, longitude, name, address }) => {
			const ent = resolveChat(target, true)
			return sentView(await act.sendLocation(storedChatJid(ent.jid), { latitude, longitude, name, address }))
		}
	)

	defineTool(
		server,
		'wa_send_poll',
		{
			title: 'Send poll',
			description: 'Send a poll (2-12 options) to a person or group. multi_select lets voters choose several options.',
			input: {
				target: z.string().describe(TARGET),
				question: z.string().min(1),
				options: z.array(z.string().min(1)).min(2).max(12),
				multi_select: z.boolean().default(false)
			},
			hints: sendHints
		},
		async ({ target, question, options, multi_select }) => {
			const ent = resolveChat(target, true)
			return sentView(await act.sendPoll(storedChatJid(ent.jid), { question, options, multiSelect: multi_select }))
		}
	)

	defineTool(
		server,
		'wa_send_contact',
		{
			title: 'Send contact card',
			description: "Share a contact card. `contact` is the person whose card to share (name or number; must have a known phone number).",
			input: { target: z.string().describe(TARGET), contact: z.string().describe('Person to share (name/number).') },
			hints: sendHints
		},
		async ({ target, contact }) => {
			const ent = resolveChat(target, true)
			const p = resolvePerson(contact, true)
			const v = describePerson(p.jid)
			const phone = (v.number ?? p.number)?.replace(/\D/g, '')
			if (!phone) throw new UserError(`${v.name} has no known phone number (hidden by WhatsApp privacy), so a contact card cannot be created.`)
			return { ...sentView(await act.sendContactCard(storedChatJid(ent.jid), { name: v.name, phone })), shared: { name: v.name, number: `+${phone}` } }
		}
	)

	defineTool(
		server,
		'wa_react',
		{
			title: 'React to message',
			description: 'React to a message with an emoji (e.g. "👍"). Pass an empty string to remove your reaction. Needs chat + message_id.',
			input: { chat: z.string(), message_id: z.string(), emoji: z.string().max(16) },
			hints: { ...sendHints, idempotent: true }
		},
		async ({ chat, message_id, emoji }) => {
			const { jid, ent } = msgChat(chat)
			await act.react(jid, message_id, emoji)
			return { ok: true, chat: describeChat(ent.jid), message_id, emoji }
		}
	)

	defineTool(
		server,
		'wa_edit_message',
		{
			title: 'Edit sent message',
			description: 'Edit the text of one of YOUR OWN previously sent text messages (WhatsApp allows this for ~15 minutes).',
			input: { chat: z.string(), message_id: z.string(), text: z.string().min(1) },
			hints: { ...sendHints, idempotent: true }
		},
		async ({ chat, message_id, text }) => {
			const { jid, ent } = msgChat(chat)
			await act.editMessage(jid, message_id, text)
			return { ok: true, chat: describeChat(ent.jid), message_id }
		}
	)

	defineTool(
		server,
		'wa_delete_message',
		{
			title: 'Delete message',
			description: 'DESTRUCTIVE: delete a message. for_everyone=true (default) revokes it for all participants (only works for your own recent messages, or as group admin); false removes it only from this device.',
			input: { chat: z.string(), message_id: z.string(), for_everyone: z.boolean().default(true) },
			hints: { ...sendHints, destructive: true, idempotent: true }
		},
		async ({ chat, message_id, for_everyone }) => {
			const { jid, ent } = msgChat(chat)
			await act.deleteMessage(jid, message_id, for_everyone)
			return { ok: true, chat: describeChat(ent.jid), message_id, for_everyone }
		}
	)

	defineTool(
		server,
		'wa_mark_read',
		{
			title: 'Mark chat as read',
			description: 'Mark recent incoming messages in a chat as read (sends read receipts) and reset its unread counter.',
			input: { chat: z.string() },
			hints: { ...sendHints, idempotent: true }
		},
		async ({ chat }) => {
			const { jid, ent } = msgChat(chat)
			const n = await act.markRead(jid)
			return { ok: true, chat: describeChat(ent.jid), messages_marked: n }
		}
	)
}
