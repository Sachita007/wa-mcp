// CONTRACT STUB — implemented by the MCP agent. Keep exported names/signatures stable.
// The app lifecycle (DB open, WhatsApp start, webhooks/rules/scheduler) is handled by src/app.ts — NOT here.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'

/** Build a new MCP server instance with all wa_* tools, resources and prompts registered. */
export function createMcpServer(): McpServer {
	throw new Error('not implemented')
}

/**
 * Handle one HTTP request to the MCP endpoint (Streamable HTTP, Web-standard Request/Response — used inside Bun.serve).
 * Manages MCP sessions (mcp-session-id header) internally.
 */
export async function handleMcpRequest(_req: Request): Promise<Response> {
	throw new Error('not implemented')
}

/** Serve MCP over stdio in this process (stdin/stdout). Resolves when the transport closes. */
export async function runStdio(): Promise<void> {
	throw new Error('not implemented')
}

/** Close all open HTTP MCP sessions (shutdown). */
export async function closeMcpSessions(): Promise<void> {
	throw new Error('not implemented')
}
