import { EventEmitter } from 'node:events'
import type { ConnectionStatus, MentionRow, MessageRow, ReactionRow } from './types.ts'

/**
 * In-process typed event bus. The WhatsApp core (src/wa) emits AFTER persisting to SQLite;
 * rules/webhooks/scheduler/MCP notifications subscribe.
 *
 * These names are also the public webhook event names (webhooks subscribe to a subset or "*").
 */
export interface AppEvents {
	'connection.update': ConnectionStatus
	'message.received': MessageRow // new incoming OR outgoing (from_me=1) message, already stored
	'message.updated': MessageRow // edited
	'message.deleted': { chat_jid: string; id: string }
	'reaction': ReactionRow & { removed: boolean }
	'mention': MentionRow // you were @mentioned / replied to (kind), already stored in mentions table
	'group.participants': { group_jid: string; action: 'add' | 'remove' | 'promote' | 'demote' | 'modify'; participants: string[]; by: string | null }
	'group.updated': { group_jid: string; changes: Record<string, unknown> }
	'history.sync': { messages: number; chats: number; contacts: number; is_latest: boolean }
}

export type AppEventName = keyof AppEvents

export const WEBHOOK_EVENT_NAMES = [
	'message.received',
	'message.updated',
	'message.deleted',
	'reaction',
	'mention',
	'group.participants',
	'group.updated',
	'connection.update',
	'rule.matched', // emitted by the rules engine (src/rules), not on this bus
	'analysis.completed' // emitted after every Codex AI analysis, manual or scheduled (src/ai)
] as const
export type WebhookEventName = (typeof WEBHOOK_EVENT_NAMES)[number]

class TypedBus {
	private ee = new EventEmitter()
	constructor() {
		this.ee.setMaxListeners(100)
	}
	on<K extends AppEventName>(event: K, fn: (payload: AppEvents[K]) => void) {
		this.ee.on(event, fn)
		return () => this.ee.off(event, fn)
	}
	emit<K extends AppEventName>(event: K, payload: AppEvents[K]) {
		// listeners must never crash the emitter (e.g. WhatsApp event loop)
		for (const fn of this.ee.listeners(event)) {
			try {
				const r = (fn as (p: AppEvents[K]) => unknown)(payload)
				if (r && typeof (r as Promise<unknown>).catch === 'function') (r as Promise<unknown>).catch(err => console.error(`[bus] ${event} listener failed`, err))
			} catch (err) {
				console.error(`[bus] ${event} listener failed`, err)
			}
		}
	}
}

export const bus = new TypedBus()
