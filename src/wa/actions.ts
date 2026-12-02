// CONTRACT STUB — implemented by the wa-actions agent. Keep exported names/signatures stable.
// All functions take already-resolved JIDs (resolution from numbers/names happens in src/resolve, called by MCP tools).
import type { GroupRow } from '../types.ts'

export interface SentRef {
	id: string
	chat_jid: string
	timestamp: number
}

export type MediaKind = 'image' | 'video' | 'audio' | 'voice' | 'document' | 'sticker'

export async function sendText(_chatJid: string, _text: string, _opts?: { replyToId?: string; mentions?: string[] }): Promise<SentRef> {
	throw new Error('not implemented')
}
export async function sendMedia(
	_chatJid: string,
	_media: { path?: string; url?: string; kind: MediaKind; caption?: string; filename?: string; mimetype?: string; replyToId?: string; mentions?: string[] }
): Promise<SentRef> {
	throw new Error('not implemented')
}
export async function sendLocation(_chatJid: string, _loc: { latitude: number; longitude: number; name?: string; address?: string }): Promise<SentRef> {
	throw new Error('not implemented')
}
export async function sendPoll(_chatJid: string, _poll: { question: string; options: string[]; multiSelect?: boolean }): Promise<SentRef> {
	throw new Error('not implemented')
}
export async function sendContactCard(_chatJid: string, _contact: { name: string; phone: string }): Promise<SentRef> {
	throw new Error('not implemented')
}
/** emoji '' removes the reaction */
export async function react(_chatJid: string, _messageId: string, _emoji: string): Promise<void> {
	throw new Error('not implemented')
}
export async function editMessage(_chatJid: string, _messageId: string, _newText: string): Promise<void> {
	throw new Error('not implemented')
}
export async function deleteMessage(_chatJid: string, _messageId: string, _forEveryone?: boolean): Promise<void> {
	throw new Error('not implemented')
}
/** Mark all (or up to messageId) unread messages in chat as read. */
export async function markRead(_chatJid: string): Promise<number> {
	throw new Error('not implemented')
}
export async function setPresence(_chatJid: string, _state: 'composing' | 'recording' | 'paused' | 'available' | 'unavailable'): Promise<void> {
	throw new Error('not implemented')
}
/** Download media of a stored message into paths().media; updates messages.media_path. */
export async function downloadMedia(_chatJid: string, _messageId: string): Promise<{ path: string; mimetype: string | null; size: number }> {
	throw new Error('not implemented')
}
/** Ask the phone for `count` older messages before the oldest stored message in chat. Results arrive async via history sync. */
export async function fetchHistory(_chatJid: string, _count: number): Promise<{ requested: number; before_timestamp: number | null }> {
	throw new Error('not implemented')
}

// ---- groups ----
export async function groupCreate(_subject: string, _participantJids: string[]): Promise<GroupRow> {
	throw new Error('not implemented')
}
export async function groupParticipants(
	_groupJid: string,
	_jids: string[],
	_action: 'add' | 'remove' | 'promote' | 'demote'
): Promise<{ jid: string; status: string }[]> {
	throw new Error('not implemented')
}
export async function groupUpdate(_groupJid: string, _changes: { subject?: string; description?: string; announce?: boolean; restrict?: boolean }): Promise<GroupRow> {
	throw new Error('not implemented')
}
export async function groupInviteLink(_groupJid: string, _revoke?: boolean): Promise<string> {
	throw new Error('not implemented')
}
export async function groupLeave(_groupJid: string): Promise<void> {
	throw new Error('not implemented')
}
/** Fetch fresh metadata from WhatsApp and store it. */
export async function refreshGroup(_groupJid: string): Promise<GroupRow> {
	throw new Error('not implemented')
}
/** Fetch all participating groups and store them. Returns count. */
export async function refreshAllGroups(): Promise<number> {
	throw new Error('not implemented')
}

// ---- contacts ----
export async function checkNumbers(_phones: string[]): Promise<{ phone: string; exists: boolean; jid: string | null }[]> {
	throw new Error('not implemented')
}
export async function getProfile(_jid: string): Promise<{ jid: string; status: string | null; picture_url: string | null; business: Record<string, unknown> | null }> {
	throw new Error('not implemented')
}
export async function setBlocked(_jid: string, _blocked: boolean): Promise<void> {
	throw new Error('not implemented')
}
