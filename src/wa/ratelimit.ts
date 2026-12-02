import { getSetting } from '../settings.ts'
import { UserError } from '../types.ts'

/**
 * Token bucket for outgoing messages (ban protection).
 * Capacity = send_rate_per_minute, refilled continuously. Slots are reserved (tokens may go negative)
 * so concurrent senders queue fairly. If the wait would exceed maxWaitMs, a UserError is thrown.
 */
const opts = {
	maxWaitMs: 60_000,
	jitter: true,
	sleep: (ms: number) => new Promise<void>(r => setTimeout(r, ms))
}

let tokens: number | null = null
let last = 0

/** Test hook: tweak limiter behaviour. */
export function configureRateLimiter(o: Partial<typeof opts>) {
	Object.assign(opts, o)
}

export function resetRateLimiter() {
	tokens = null
	last = 0
}

export async function acquireSendSlot(): Promise<void> {
	const perMin = Math.max(1, Math.floor(getSetting('send_rate_per_minute') || 20))
	const now = Date.now()
	if (tokens === null) {
		tokens = perMin
	} else {
		tokens = Math.min(perMin, tokens + ((now - last) / 60_000) * perMin)
	}
	last = now
	let waitMs = 0
	if (tokens < 1) {
		waitMs = Math.ceil(((1 - tokens) / perMin) * 60_000)
		if (waitMs > opts.maxWaitMs) {
			throw new UserError(
				`Send rate limit reached (${perMin} messages/minute, to protect your number from WhatsApp bans). Wait a bit and try again, or raise the "send_rate_per_minute" setting.`
			)
		}
	}
	tokens -= 1
	if (waitMs > 0) await opts.sleep(waitMs)
	if (opts.jitter) await opts.sleep(300 + Math.floor(Math.random() * 600))
}
