import type { AnalysisType } from './index.ts'

export type JsonSchema = Record<string, unknown>

const str = { type: 'string' }
const strNull = { type: ['string', 'null'] }
const int = { type: 'integer' }
const bool = { type: 'boolean' }
const num = { type: 'number' }
const arr = (items: JsonSchema): JsonSchema => ({ type: 'array', items })
/** Strict object: every property required, no extras (OpenAI structured-output compatible). */
const obj = (props: Record<string, JsonSchema>): JsonSchema => ({ type: 'object', properties: props, required: Object.keys(props), additionalProperties: false })

export const SCHEMAS: Record<AnalysisType, JsonSchema> = {
	summary: obj({ summary: str, key_points: arr(str), participants_active: arr(str) }),
	action_items: obj({ items: arr(obj({ task: str, owner: strNull, due: strNull, source_time: strNull, status: { type: 'string', enum: ['open', 'done', 'unclear'] } })) }),
	decisions: obj({ decisions: arr(obj({ decision: str, made_by: strNull, time: strNull, context: str })) }),
	open_questions: obj({ questions: arr(obj({ question: str, asked_by: strNull, time: strNull, answered: bool })) }),
	sentiment: obj({
		overall: str,
		score: num,
		by_person: arr(obj({ name: str, sentiment: str, note: str })),
		notable_moments: arr(str)
	}),
	topics: obj({ topics: arr(obj({ topic: str, summary: str, message_count_estimate: int, participants: arr(str) })) }),
	per_person: obj({ people: arr(obj({ name: str, number: strNull, message_count: int, summary: str, key_contributions: arr(str) })) }),
	custom: obj({ answer: str, details: arr(str) })
}

/** Schema for intermediate chunk notes in map-reduce mode. */
export const PARTIAL_SCHEMA: JsonSchema = obj({ notes: arr(str) })

export const INSTRUCTIONS: Record<AnalysisType, string> = {
	summary: 'Summarize the conversation: what was discussed overall, the key points, and who was most active.',
	action_items: 'Extract every action item / task / commitment. For each: the task, who owns it (name, or null), due date/time if stated (or null), the timestamp of the source message (or null), and status (open, done, unclear).',
	decisions: 'Extract every decision that was made: what was decided, by whom (or null), when (or null) and the context/reason.',
	open_questions: 'List questions that were asked: who asked (or null), when (or null), and whether the question was answered later in the conversation.',
	sentiment: 'Analyze sentiment and tone. Give an overall description, an overall score from -1 (very negative) to 1 (very positive), per-person sentiment with a short note, and notable moments (conflicts, enthusiasm, tension).',
	topics: 'Identify the distinct topics discussed. For each: a short topic title, a one or two sentence summary, an estimate of how many messages relate to it, and the participants involved.',
	per_person: 'For each participant: their name, phone number if visible (or null), approximate message count, a short summary of what they talked about, and their key contributions.',
	custom: 'Answer the user\'s request about the conversation (see additional instructions). Give a direct answer and supporting details as a list.'
}

export const SHAPE_PROSE: Record<AnalysisType, string> = {
	summary: '{ "summary": string, "key_points": string[], "participants_active": string[] }',
	action_items: '{ "items": [{ "task", "owner" | null, "due" | null, "source_time" | null, "status": "open"|"done"|"unclear" }] }',
	decisions: '{ "decisions": [{ "decision", "made_by" | null, "time" | null, "context" }] }',
	open_questions: '{ "questions": [{ "question", "asked_by" | null, "time" | null, "answered": boolean }] }',
	sentiment: '{ "overall": string, "score": number (-1..1), "by_person": [{ "name", "sentiment", "note" }], "notable_moments": string[] }',
	topics: '{ "topics": [{ "topic", "summary", "message_count_estimate": number, "participants": string[] }] }',
	per_person: '{ "people": [{ "name", "number" | null, "message_count": number, "summary", "key_contributions": string[] }] }',
	custom: '{ "answer": string, "details": string[] }'
}
