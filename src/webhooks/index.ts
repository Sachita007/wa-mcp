// CONTRACT STUB — implemented by the webhooks agent. Keep exported names/signatures stable.
import type { WebhookDeliveryRow, WebhookRow } from '../types.ts'
import type { WebhookEventName } from '../events.ts'

export interface WebhookView {
	id: number
	name: string
	url: string
	events: string[]
	enabled: boolean
	secret_preview: string // first 6 chars + "…"
	created_at: string
}

export function createWebhook(_input: { name: string; url: string; events?: string[]; secret?: string }): WebhookView & { secret: string } {
	throw new Error('not implemented')
}
/** idOrName: numeric id or name (case-insensitive) */
export function getWebhook(_idOrName: string | number): WebhookRow | null {
	throw new Error('not implemented')
}
export function updateWebhook(
	_idOrName: string | number,
	_patch: { name?: string; url?: string; events?: string[]; enabled?: boolean; rotate_secret?: boolean }
): WebhookView & { secret?: string } {
	throw new Error('not implemented')
}
export function deleteWebhook(_idOrName: string | number): boolean {
	throw new Error('not implemented')
}
export function listWebhooks(): WebhookView[] {
	throw new Error('not implemented')
}
/** Queue a delivery to one webhook (ignores its event filter). Returns delivery id. */
export function enqueueDelivery(_webhookId: number, _event: WebhookEventName | string, _data: unknown): number {
	throw new Error('not implemented')
}
/** Queue delivery to every enabled webhook subscribed to event (or "*"). */
export function dispatchEvent(_event: WebhookEventName, _data: unknown): number[] {
	throw new Error('not implemented')
}
/** Send a sample event immediately and return the result. */
export async function testWebhook(_idOrName: string | number): Promise<{ ok: boolean; status: number | null; error: string | null; duration_ms: number }> {
	throw new Error('not implemented')
}
export function listDeliveries(_opts: { webhook?: string | number; status?: 'pending' | 'success' | 'failed'; limit?: number }): WebhookDeliveryRow[] {
	throw new Error('not implemented')
}
/** Re-queue a failed delivery. */
export function retryDelivery(_deliveryId: number): void {
	throw new Error('not implemented')
}
/** Start background delivery worker + bus->webhook forwarding. Idempotent. */
export function startWebhooks(): void {
	throw new Error('not implemented')
}
export function stopWebhooks(): void {
	throw new Error('not implemented')
}
