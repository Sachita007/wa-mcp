import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import QRCode from 'qrcode'
import { z } from 'zod'
import { appState } from '../../app.ts'
import { db } from '../../db/index.ts'
import { codexStatus } from '../../ai/index.ts'
import { defaultCountryCode, describePerson, normalizePhone } from '../../resolve/index.ts'
import { wa } from '../../wa/client.ts'
import { UserError } from '../../types.ts'
import { RawResult, defineTool } from '../util.ts'

function safeAppState() {
	try {
		return appState()
	} catch {
		return null
	}
}

export async function buildStatus() {
	const st = wa.status()
	const count = (sql: string) => (db().query(sql).get() as { c: number }).c
	let codex: unknown = null
	try {
		const c = await codexStatus()
		codex = { available: c.available, logged_in: c.logged_in, version: c.version, detail: c.detail }
	} catch {
		codex = { available: false }
	}
	return {
		state: st.state,
		connected: st.state === 'open',
		me: st.me ? { ...describePerson(st.me.jid, st.me.name), name: st.me.name ?? 'You' } : null,
		connected_since: st.connected_since ? new Date(st.connected_since).toISOString() : null,
		last_disconnect_reason: st.last_disconnect_reason,
		history_sync: st.history_sync,
		app: safeAppState(),
		ai_codex: codex,
		counts: {
			chats: count('SELECT COUNT(*) c FROM chats'),
			messages: count('SELECT COUNT(*) c FROM messages'),
			unread_mentions: count('SELECT COUNT(*) c FROM mentions WHERE read = 0'),
			unread_chats: count('SELECT COUNT(*) c FROM chats WHERE unread_count > 0')
		}
	}
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export function registerConnectionTools(server: McpServer) {
	defineTool(
		server,
		'wa_status',
		{
			title: 'WhatsApp status',
			description:
				'Connection status of the WhatsApp link: state (idle|connecting|qr|pairing|open|closed|logged_out), which account is linked, history-sync progress, app/server info, whether the local Codex AI is available, and counts of chats, messages and unread mentions. Call this first if anything seems disconnected.',
			input: {},
			hints: { readOnly: true }
		},
		() => buildStatus()
	)

	defineTool(
		server,
		'wa_connect',
		{
			title: 'Connect / link WhatsApp',
			description:
				'Start the WhatsApp connection. If the device is not linked yet, returns a QR code image to scan (WhatsApp > Linked devices > Link a device) plus the setup page URL. Pass `phone` (with country code, e.g. "+91 98765 43210") to get a pairing code instead (WhatsApp > Linked devices > Link with phone number). If already connected, just says so.',
			input: { phone: z.string().optional().describe('Your own phone number, to link via pairing code instead of QR.') },
			hints: { idempotent: true, openWorld: true }
		},
		async ({ phone }) => {
			const setup = safeAppState()?.http_url ?? null
			const setupLine = setup ? `Setup page: ${setup}` : ''
			let st = wa.status()
			if (st.state === 'open') return { state: 'open', message: `Already connected${st.me?.phone ? ` as +${st.me.phone}` : ''}.` }
			if (phone) {
				const digits = normalizePhone(phone, defaultCountryCode())
				if (!digits) throw new UserError(`"${phone}" is not a valid phone number. Include the country code, e.g. +919876543210.`)
				if (['idle', 'closed', 'logged_out'].includes(st.state)) await wa.start({ pairingPhone: digits })
				const code = await wa.requestPairingCode(digits)
				return {
					state: 'pairing',
					pairing_code: code,
					instructions: `On the phone with +${digits}: open WhatsApp > Settings > Linked devices > Link a device > "Link with phone number instead", then enter the code ${code}. ${setupLine}`.trim()
				}
			}
			if (['idle', 'closed', 'logged_out'].includes(st.state)) await wa.start()
			const end = Date.now() + 20_000
			while (Date.now() < end) {
				st = wa.status()
				if (st.state === 'qr' || st.state === 'open') break
				await sleep(300)
			}
			if (st.state === 'open') return { state: 'open', message: 'Connected using the saved session.' }
			if (st.state === 'qr' && st.qr) {
				const buf = await QRCode.toBuffer(st.qr, { width: 420, margin: 2 })
				return new RawResult([
					{
						type: 'text',
						text: `Scan this QR code with WhatsApp on your phone: Settings > Linked devices > Link a device. The QR refreshes every ~20 seconds; call wa_connect again for a fresh one, then wa_status to confirm. ${setupLine}`.trim()
					},
					{ type: 'image', data: buf.toString('base64'), mimeType: 'image/png' }
				])
			}
			return { state: st.state, message: 'Connection is still starting. Call wa_connect or wa_status again in a few seconds.', setup_page: setup }
		}
	)

	defineTool(
		server,
		'wa_logout',
		{
			title: 'Log out of WhatsApp',
			description: 'DESTRUCTIVE: unlink this device from WhatsApp and delete the saved session (stored messages stay). You must re-scan a QR code afterwards. Requires confirm: true.',
			input: { confirm: z.boolean().describe('Must be true to proceed.') },
			hints: { destructive: true, openWorld: true }
		},
		async ({ confirm }) => {
			if (confirm !== true) throw new UserError('Logging out unlinks WhatsApp and deletes the session. Ask the user, then call again with confirm: true.')
			await wa.logout()
			return { state: 'logged_out', message: 'Logged out. Use wa_connect to link again.' }
		}
	)
}
