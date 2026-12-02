// MCP server: tool registry + Streamable HTTP session handling + stdio.
// The app lifecycle (DB open, WhatsApp start, webhooks/rules/scheduler) is handled by src/app.ts — NOT here.
import { randomUUID } from 'node:crypto'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js'
import { APP_NAME, APP_VERSION } from '../config.ts'
import { childLogger } from '../logger.ts'
import { registerAdminTools } from './tools/admin.ts'
import { registerAiTools } from './tools/ai.ts'
import { registerConnectionTools } from './tools/connection.ts'
import { registerContactTools } from './tools/contacts.ts'
import { registerGroupTools } from './tools/groups.ts'
import { registerMentionTools } from './tools/mentions.ts'
import { registerMessageTools } from './tools/messages.ts'
import { registerResourcesAndPrompts } from './tools/resources.ts'
import { registerSendTools } from './tools/send.ts'
import { registerWebhookTools } from './tools/webhooks.ts'

const log = childLogger('mcp')

const INSTRUCTIONS = `WhatsApp access (read history, search, send, groups, mentions, webhooks, AI analysis). Tools are prefixed wa_.
- Never ask the user for JIDs. Identify people and chats by phone number ("+91 98765 43210"), contact name, group name, or an alias (wa_alias_set). Ids in outputs are for reference only.
- If a name might be ambiguous (or a tool returns candidates), call wa_resolve / wa_find_contact / wa_find_group and ask the user which one -- never guess a recipient. Sending requires an exact or unique name match.
- Sending tools (wa_send_*, wa_react, wa_edit_message, wa_delete_message, group changes) really act on WhatsApp: confirm recipient and content with the user when there is any doubt.
- Times ("from"/"to"/"since") accept "today", "yesterday", "2026-11-20", "2026-11-20 14:00", ISO 8601, unix seconds, or relative "24h"/"7d". A bare "to" date covers that whole day. Times are shown in the configured timezone (wa_get_settings).
- To read a lot of history cheaply use wa_get_messages with format="transcript". Page with next_cursor. Use wa_search_messages for keyword lookup, wa_fetch_history to pull older messages from the phone.
- wa_get_mentions shows unread @mentions/replies/keyword hits; clear them with wa_mark_mentions_read.
- If WhatsApp is not linked or not connected, call wa_status then wa_connect (shows a QR code to scan).
- wa_analyze_messages with provider "client" returns a transcript for YOU to analyze.`

/** Build a new MCP server instance with all wa_* tools, resources and prompts registered. */
export function createMcpServer(): McpServer {
	const server = new McpServer(
		{ name: APP_NAME, version: APP_VERSION },
		{ instructions: INSTRUCTIONS, capabilities: { resources: { subscribe: true, listChanged: false }, logging: {} } }
	)
	registerConnectionTools(server)
	registerMessageTools(server)
	registerSendTools(server)
	registerGroupTools(server)
	registerContactTools(server)
	registerMentionTools(server)
	registerWebhookTools(server)
	registerAiTools(server)
	registerAdminTools(server)
	registerResourcesAndPrompts(server)
	return server
}

// ---------------------------------------------------------------- HTTP sessions
const IDLE_MS = 30 * 60_000
interface Session {
	transport: WebStandardStreamableHTTPServerTransport
	server: McpServer
	lastSeen: number
}
const sessions = new Map<string, Session>()
let sweeper: ReturnType<typeof setInterval> | null = null

function ensureSweeper() {
	if (sweeper) return
	sweeper = setInterval(() => {
		const now = Date.now()
		for (const [id, s] of sessions) {
			if (now - s.lastSeen > IDLE_MS) {
				log.info({ session: id }, 'closing idle MCP session')
				sessions.delete(id)
				void s.transport.close().catch(() => {})
			}
		}
	}, 60_000)
	sweeper.unref?.()
}

function jsonError(status: number, code: number, message: string): Response {
	return new Response(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }), { status, headers: { 'content-type': 'application/json' } })
}

/**
 * Handle one HTTP request to the MCP endpoint (Streamable HTTP, Web-standard Request/Response — used inside Bun.serve).
 * Manages MCP sessions (mcp-session-id header) internally.
 */
export async function handleMcpRequest(req: Request): Promise<Response> {
	ensureSweeper()
	const sid = req.headers.get('mcp-session-id')
	if (sid) {
		const s = sessions.get(sid)
		if (!s) return jsonError(404, -32001, 'Session not found. Start a new session with an initialize request.')
		s.lastSeen = Date.now()
		return s.transport.handleRequest(req)
	}
	if (req.method !== 'POST') return jsonError(400, -32000, 'Bad Request: missing mcp-session-id header.')
	let body: unknown
	try {
		body = await req.json()
	} catch {
		return jsonError(400, -32700, 'Parse error: invalid JSON.')
	}
	const msgs = Array.isArray(body) ? body : [body]
	if (!msgs.some((m) => isInitializeRequest(m))) return jsonError(400, -32000, 'Bad Request: no session. Send an initialize request first.')

	const server = createMcpServer()
	const session: Session = { transport: null as never, server, lastSeen: Date.now() }
	const transport = new WebStandardStreamableHTTPServerTransport({
		sessionIdGenerator: () => randomUUID(),
		onsessioninitialized: (id) => {
			sessions.set(id, session)
			log.info({ session: id }, 'MCP session started')
		},
		onsessionclosed: (id) => {
			sessions.delete(id)
		}
	})
	session.transport = transport
	transport.onclose = () => {
		if (transport.sessionId) sessions.delete(transport.sessionId)
	}
	await server.connect(transport)
	const res = await transport.handleRequest(req, { parsedBody: body })
	if (!transport.sessionId) void server.close().catch(() => {})
	return res
}

/** Serve MCP over stdio in this process (stdin/stdout). Resolves when the transport closes. */
export async function runStdio(): Promise<void> {
	const server = createMcpServer()
	const transport = new StdioServerTransport()
	await new Promise<void>((resolve) => {
		const prev = transport.onclose
		transport.onclose = () => {
			prev?.()
			resolve()
		}
		server.connect(transport).catch((e) => {
			log.error({ err: e }, 'stdio connect failed')
			resolve()
		})
	})
}

/** Close all open HTTP MCP sessions (shutdown). */
export async function closeMcpSessions(): Promise<void> {
	if (sweeper) clearInterval(sweeper)
	sweeper = null
	const all = [...sessions.values()]
	sessions.clear()
	await Promise.all(all.map((s) => s.transport.close().catch(() => {})))
}
