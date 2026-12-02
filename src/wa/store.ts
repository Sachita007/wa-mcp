// CONTRACT STUB — implemented by the wa-core agent. Keep exported names/signatures stable.
import type { GroupMetadata, WAMessage } from 'baileys'
import type { MessageRow } from '../types.ts'

/** Normalize + persist messages (insert or ignore duplicates). Emits bus events for source 'live' only. Returns stored rows. */
export function storeMessages(_msgs: WAMessage[], _opts: { source: 'live' | 'history' | 'sent' }): MessageRow[] {
	throw new Error('not implemented')
}

/** Upsert group + participants from Baileys GroupMetadata. */
export function upsertGroupMetadata(_meta: GroupMetadata): void {
	throw new Error('not implemented')
}

/** Raw WAMessage for a stored message (from messages.raw), or null if not stored/raw disabled. */
export function getRawMessage(_chatJid: string, _id: string): WAMessage | null {
	throw new Error('not implemented')
}

/** Stored message row, or null. */
export function getMessageRow(_chatJid: string, _id: string): MessageRow | null {
	throw new Error('not implemented')
}

/** Record LID <-> PN mapping and merge contacts accordingly. */
export function recordLidMapping(_lid: string, _pnJid: string): void {
	throw new Error('not implemented')
}
