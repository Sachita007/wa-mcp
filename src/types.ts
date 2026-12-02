/**
 * Shared types used across modules. DB row types mirror src/db/schema.ts exactly.
 *
 * Terminology:
 *  - jid:    Baileys/WhatsApp id. Person: "919876543210@s.whatsapp.net" (PN) or "123456789@lid" (privacy id).
 *            Group: "120363...@g.us". We store JIDs internally but NEVER require users to type them.
 *  - phone:  E.164 without "+", digits only, e.g. "919876543210". Displayed as "+919876543210".
 */

export type ChatType = 'dm' | 'group' | 'broadcast' | 'newsletter' | 'status'

export type MessageType =
	| 'text'
	| 'image'
	| 'video'
	| 'audio'
	| 'voice'
	| 'document'
	| 'sticker'
	| 'location'
	| 'contact'
	| 'poll'
	| 'reaction'
	| 'system'
	| 'other'

// ---------- DB rows ----------
export interface ContactRow {
	jid: string // canonical person jid (PN jid preferred, else LID jid)
	lid: string | null // "...@lid" if known
	phone: string | null // digits only, null if hidden (LID-only)
	saved_name: string | null // name from phone address book (contacts.upsert `name`)
	push_name: string | null // name the person set on WhatsApp (notify / pushName)
	verified_name: string | null // WhatsApp Business verified name
	local_name: string | null // name set inside wa-mcp via wa_contact_rename
	is_business: number // 0/1
	updated_at: number // unix ms
}

export interface ChatRow {
	jid: string
	type: ChatType
	name: string | null // group subject / contact display name cache
	unread_count: number
	last_message_at: number | null // unix seconds
	archived: number
	muted_until: number | null
	updated_at: number // unix ms
}

export interface GroupRow {
	jid: string
	subject: string | null
	description: string | null
	owner_jid: string | null
	created_at_wa: number | null // unix seconds
	size: number | null
	announce: number // 0/1 only admins can send
	restrict: number // 0/1 only admins can edit info
	updated_at: number
}

export interface GroupParticipantRow {
	group_jid: string
	participant_jid: string
	phone: string | null
	admin: 'admin' | 'superadmin' | null
}

export interface MessageRow {
	rowid?: number
	id: string // WhatsApp message key id
	chat_jid: string
	sender_jid: string | null // null => from me in DMs? no: always set; for from_me it's my jid
	sender_phone: string | null
	sender_name: string | null // pushName at time of message (fallback for display)
	from_me: number // 0/1
	timestamp: number // unix seconds
	type: MessageType
	text: string | null // text body or caption; for poll: question; location: "lat,lng name"
	quoted_id: string | null
	quoted_sender_jid: string | null
	quoted_text: string | null
	mentions: string // JSON array of mentioned jids ("[]" if none)
	media_mimetype: string | null
	media_size: number | null
	media_filename: string | null
	media_path: string | null // local path once downloaded
	edited: number // 0/1
	deleted: number // 0/1 (revoked)
	raw: string | null // JSON of the WAMessage (BufferJSON) — needed for media download/quoting
	created_at: number // unix ms (when stored)
}

export interface ReactionRow {
	chat_jid: string
	message_id: string
	reactor_jid: string
	emoji: string
	timestamp: number
}

export type MentionKind = 'mention' | 'reply' | 'keyword'
export interface MentionRow {
	id: number
	chat_jid: string
	message_id: string
	sender_jid: string | null
	kind: MentionKind
	timestamp: number // unix seconds
	read: number // 0/1
}

export interface WebhookRow {
	id: number
	name: string
	url: string
	secret: string
	events: string // JSON array of WebhookEventName, ["*"] for all
	enabled: number
	created_at: number
}

export interface WebhookDeliveryRow {
	id: number
	webhook_id: number
	event: string
	payload: string // JSON
	status: 'pending' | 'success' | 'failed'
	attempts: number
	last_status_code: number | null
	last_error: string | null
	next_attempt_at: number | null // unix ms
	created_at: number
	delivered_at: number | null
}

export type RuleTrigger = 'mention' | 'reply' | 'keyword' | 'sender' | 'any_message'
export interface RuleConfig {
	chats?: string[] // chat jids to restrict to (empty/undefined = all)
	senders?: string[] // person jids
	keywords?: string[] // case-insensitive substrings (for 'keyword')
	include_from_me?: boolean
	groups_only?: boolean
	dms_only?: boolean
}
export interface RuleRow {
	id: number
	name: string
	trigger: RuleTrigger
	config: string // JSON RuleConfig
	webhook_id: number
	enabled: number
	created_at: number
}

export interface AnalysisRow {
	id: number
	chat_jid: string
	from_ts: number
	to_ts: number
	type: string
	prompt: string | null
	provider: string
	result: string // JSON
	message_count: number
	created_at: number
	schedule_id: number | null
}

export interface ScheduleRow {
	id: number
	name: string
	cron: string
	chat_jid: string
	type: string
	prompt: string | null
	range_hours: number
	webhook_id: number | null
	enabled: number
	last_run_at: number | null
	created_at: number
	/** interval schedules: run every N seconds (cron is '') */
	every_sec: number | null
	since_last: number
	skip_empty: number
	last_status: string | null
}

// ---------- Human-readable views (what MCP tools / webhooks / AI see) ----------
export interface PersonView {
	name: string // best display name; falls back to "+<phone>" or "Unknown"
	number: string | null // "+919876543210" or null when hidden (LID-only)
	hidden?: boolean // true when number unknown because of LID privacy
	is_me?: boolean
	id: string // jid (secondary, for advanced use)
}

export interface ChatView {
	name: string
	type: ChatType
	number?: string | null // for DMs
	id: string // jid
}

export interface MessageView {
	id: string
	chat: ChatView
	sender: PersonView
	from_me: boolean
	time: string // formatted in configured timezone, "2026-12-02 14:32"
	timestamp: number // unix seconds
	type: MessageType
	text: string | null // with @<number> mentions rewritten to @<Name>
	mentions?: PersonView[]
	quoted?: { id: string; sender?: PersonView; text: string | null } | null
	media?: { mimetype: string | null; size: number | null; filename: string | null; downloaded: boolean } | null
	reactions?: { emoji: string; by: PersonView }[]
	edited?: boolean
	deleted?: boolean
}

export type EntityKind = 'person' | 'group' | 'chat'
export interface ResolvedEntity {
	kind: EntityKind // 'person' (contact), 'group', or 'chat' (other chat types like broadcast/newsletter)
	jid: string
	name: string
	number: string | null
	matched_by: 'alias' | 'jid' | 'number' | 'exact_name' | 'partial_name'
	score: number // 1 = exact
}

export type ResolveResult =
	| { status: 'ok'; match: ResolvedEntity }
	| { status: 'ambiguous'; candidates: ResolvedEntity[] }
	| { status: 'not_found'; input: string; hint?: string }

// ---------- Connection ----------
export type ConnectionState = 'idle' | 'connecting' | 'qr' | 'pairing' | 'open' | 'closed' | 'logged_out'
export interface ConnectionStatus {
	state: ConnectionState
	qr: string | null // raw QR string while state === 'qr'
	pairing_code: string | null
	me: { jid: string; lid: string | null; phone: string | null; name: string | null } | null
	connected_since: number | null // unix ms
	last_disconnect_reason: string | null
	history_sync: { in_progress: boolean; messages_synced: number }
}

/** Error whose message is safe and useful to show to the user / AI client. */
export class UserError extends Error {
	constructor(
		message: string,
		public details?: unknown
	) {
		super(message)
		this.name = 'UserError'
	}
}
