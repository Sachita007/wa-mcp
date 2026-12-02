// CONTRACT STUB — implemented by the AI agent. Keep exported names/signatures stable.
import type { AnalysisRow, ScheduleRow } from '../types.ts'

export const ANALYSIS_TYPES = ['summary', 'action_items', 'decisions', 'open_questions', 'sentiment', 'topics', 'per_person', 'custom'] as const
export type AnalysisType = (typeof ANALYSIS_TYPES)[number]

export interface AnalyzeInput {
	chatJid: string
	fromTs: number // unix seconds
	toTs: number
	type: AnalysisType
	prompt?: string // required for 'custom', optional extra instructions otherwise
	senderJid?: string // only messages from this person
	provider?: 'codex' | 'client' // override settings.ai_provider
	save?: boolean // default true (only for server-side providers)
}

export type AnalyzeOutput =
	| { provider: 'codex'; analysis_id: number | null; message_count: number; result: unknown; chat: string; range: { from: string; to: string } }
	| {
			provider: 'client'
			message_count: number
			chat: string
			range: { from: string; to: string }
			instructions: string // what the client AI should do
			transcript: string // formatted messages (possibly truncated; see truncated)
			truncated: boolean
			reason?: string // why client mode was used (e.g. codex not available)
	  }

export async function analyzeMessages(_input: AnalyzeInput): Promise<AnalyzeOutput> {
	throw new Error('not implemented')
}
export function getAnalysis(_id: number): AnalysisRow | null {
	throw new Error('not implemented')
}
export function listAnalyses(_opts: { chatJid?: string; limit?: number }): AnalysisRow[] {
	throw new Error('not implemented')
}

/** Codex CLI availability + login state. */
export async function codexStatus(): Promise<{ available: boolean; path: string | null; version: string | null; logged_in: boolean | null; detail: string | null }> {
	throw new Error('not implemented')
}

/** Activity stats for a chat in range (no AI). */
export function chatStats(_chatJid: string, _fromTs: number, _toTs: number): {
	message_count: number
	participants: { jid: string; count: number }[]
	by_day: { day: string; count: number }[]
	by_type: Record<string, number>
	busiest_hour: number | null
} {
	throw new Error('not implemented')
}

// ---- scheduled analyses ----
export function createSchedule(_input: { name: string; cron: string; chatJid: string; type: AnalysisType; prompt?: string; rangeHours?: number; webhook?: string | number }): ScheduleRow {
	throw new Error('not implemented')
}
export function listSchedules(): ScheduleRow[] {
	throw new Error('not implemented')
}
export function deleteSchedule(_idOrName: string | number): boolean {
	throw new Error('not implemented')
}
export async function runScheduleNow(_idOrName: string | number): Promise<AnalyzeOutput> {
	throw new Error('not implemented')
}
/** Start cron jobs for enabled schedules. Idempotent; re-call after create/delete is handled internally. */
export function startScheduler(): void {
	throw new Error('not implemented')
}
export function stopScheduler(): void {
	throw new Error('not implemented')
}
