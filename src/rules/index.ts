// CONTRACT STUB — implemented by the webhooks agent. Keep exported names/signatures stable.
// Rules route matching messages (mention/reply/keyword/sender/any) to a webhook as event "rule.matched".
import type { RuleConfig, RuleTrigger } from '../types.ts'
import type { ChatView, PersonView } from '../types.ts'

export interface RuleView {
	id: number
	name: string
	trigger: RuleTrigger
	chats: ChatView[]
	senders: PersonView[]
	keywords: string[]
	options: Pick<RuleConfig, 'include_from_me' | 'groups_only' | 'dms_only'>
	webhook: { id: number; name: string }
	enabled: boolean
	created_at: string
}

/** config chats/senders must already be resolved JIDs. webhook = id or name. */
export function createRule(_input: { name: string; trigger: RuleTrigger; config: RuleConfig; webhook: string | number }): RuleView {
	throw new Error('not implemented')
}
export function updateRule(_idOrName: string | number, _patch: { enabled?: boolean; config?: RuleConfig; webhook?: string | number }): RuleView {
	throw new Error('not implemented')
}
export function deleteRule(_idOrName: string | number): boolean {
	throw new Error('not implemented')
}
export function listRules(): RuleView[] {
	throw new Error('not implemented')
}
/** Subscribe to the bus and evaluate rules. Idempotent. */
export function startRules(): void {
	throw new Error('not implemented')
}
export function stopRules(): void {
	throw new Error('not implemented')
}
