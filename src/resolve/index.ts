// CONTRACT STUB — implemented by the resolver agent. Keep exported names/signatures stable.
// Converts between what humans type (numbers, names, group names, aliases) and JIDs, and renders readable views.
import type { ChatView, EntityKind, MessageRow, MessageView, PersonView, ResolvedEntity, ResolveResult } from '../types.ts'

export interface ResolveOptions {
	/** restrict to these kinds (default: all) */
	kinds?: EntityKind[]
	/** strict mode for sending: no partial/fuzzy name matches unless settings.fuzzy_send */
	forSend?: boolean
	/** max candidates returned when ambiguous (default 10) */
	limit?: number
}

/** "+91 98765-43210", "09876543210", "9876543210" -> "919876543210" (digits, E.164 w/o +). null if not a phone-like input. */
export function normalizePhone(_input: string, _defaultCountryCode?: string | null): string | null {
	throw new Error('not implemented')
}
/** Default country code: settings.default_country_code, else derived from own number (internal 'me'), else null. */
export function defaultCountryCode(): string | null {
	throw new Error('not implemented')
}
/** "919876543210@s.whatsapp.net" -> "919876543210"; LID jid -> mapped phone via lid_map/contacts or null. */
export function phoneFromJid(_jid: string): string | null {
	throw new Error('not implemented')
}
/** digits -> "<digits>@s.whatsapp.net" */
export function jidFromPhone(_phone: string): string {
	throw new Error('not implemented')
}

/** Resolve free-form input (alias | jid | number | group name | contact name). */
export function resolve(_input: string, _opts?: ResolveOptions): ResolveResult {
	throw new Error('not implemented')
}
/** Like resolve() but returns the single match or throws UserError listing candidates / not-found hint. */
export function requireOne(_input: string, _opts?: ResolveOptions): ResolvedEntity {
	throw new Error('not implemented')
}

/** Human view of a person jid (PN or LID). */
export function describePerson(_jid: string | null | undefined, _fallbackName?: string | null): PersonView {
	throw new Error('not implemented')
}
/** Human view of a chat jid. */
export function describeChat(_jid: string): ChatView {
	throw new Error('not implemented')
}
/** Full readable view of a stored message. */
export function toMessageView(_row: MessageRow, _opts?: { reactions?: boolean }): MessageView {
	throw new Error('not implemented')
}
/** Replace "@919876543210" / "@12345" (lid) tokens in text with "@Name". */
export function rewriteMentions(_text: string | null, _mentionJids: string[]): string | null {
	throw new Error('not implemented')
}
/** Compact transcript for AI / humans: "[2026-12-02 14:32] Rahul Sharma: text" one per line; media as "<image: caption>"; replies as "(↩ Name: quoted…)". */
export function formatTranscript(_rows: MessageRow[]): string {
	throw new Error('not implemented')
}

// ---- time ----
/** unix seconds -> "2026-12-02 14:32" in configured timezone */
export function formatTime(_unixSec: number): string {
	throw new Error('not implemented')
}
/**
 * Parse user time input to unix seconds. Accepts ISO datetimes, "2026-11-20" (start of day in configured tz),
 * "2026-11-20 14:00", "today", "yesterday", "now", relative "30m", "24h", "7d", "2w" (= now minus that).
 * opts.endOfDay: for date-only inputs return end of that day (use for `to`).
 */
export function parseTimeInput(_input: string, _opts?: { endOfDay?: boolean }): number {
	throw new Error('not implemented')
}

// ---- aliases & local names ----
export function setAlias(_alias: string, _jid: string): void {
	throw new Error('not implemented')
}
export function deleteAlias(_alias: string): boolean {
	throw new Error('not implemented')
}
export function listAliases(): { alias: string; target: PersonView | ChatView; kind: EntityKind }[] {
	throw new Error('not implemented')
}
/** Set (or clear with null) the wa-mcp-local display name for a person jid. */
export function setLocalName(_jid: string, _name: string | null): void {
	throw new Error('not implemented')
}
