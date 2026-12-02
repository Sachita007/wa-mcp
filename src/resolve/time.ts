import { getSetting } from '../settings.ts'
import { UserError } from '../types.ts'

const FORMATS = `Accepted: unix seconds/ms, ISO 8601 ("2026-11-20T14:00:00+05:30"), "2026-11-20", "2026-11-20 14:00", "today", "yesterday", "now", or relative "30m" / "24h" / "7d" / "2w" (meaning that long ago).`

function validTz(tz: string | null | undefined): string | null {
	if (!tz) return null
	try {
		new Intl.DateTimeFormat('en-US', { timeZone: tz })
		return tz
	} catch {
		return null
	}
}

/** Configured IANA timezone, falling back to the system timezone (or UTC). */
export function activeTimezone(): string {
	let configured: string | null = null
	try {
		configured = getSetting('timezone')
	} catch {}
	return validTz(configured) ?? validTz(Intl.DateTimeFormat().resolvedOptions().timeZone) ?? 'UTC'
}

const fmtCache = new Map<string, Intl.DateTimeFormat>()
function fmtFor(tz: string) {
	let f = fmtCache.get(tz)
	if (!f) {
		f = new Intl.DateTimeFormat('en-US', {
			timeZone: tz,
			hourCycle: 'h23',
			year: 'numeric',
			month: '2-digit',
			day: '2-digit',
			hour: '2-digit',
			minute: '2-digit',
			second: '2-digit'
		})
		fmtCache.set(tz, f)
	}
	return f
}

interface Parts {
	y: number
	mo: number
	d: number
	h: number
	mi: number
	s: number
}
function partsAt(ms: number, tz: string): Parts {
	const out: Record<string, number> = {}
	for (const p of fmtFor(tz).formatToParts(new Date(ms))) if (p.type !== 'literal') out[p.type] = Number(p.value)
	return { y: out.year!, mo: out.month!, d: out.day!, h: out.hour! % 24, mi: out.minute!, s: out.second! }
}

function offsetMs(ms: number, tz: string): number {
	const p = partsAt(ms, tz)
	return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000
}

/** Wall-clock time in tz -> unix ms. */
function zonedToMs(y: number, mo: number, d: number, h: number, mi: number, s: number, tz: string): number {
	const guess = Date.UTC(y, mo - 1, d, h, mi, s)
	let t = guess - offsetMs(guess, tz)
	const off2 = offsetMs(t, tz)
	t = guess - off2
	return t
}

const pad = (n: number) => String(n).padStart(2, '0')

export function formatTime(unixSec: number): string {
	const p = partsAt(unixSec * 1000, activeTimezone())
	return `${p.y}-${pad(p.mo)}-${pad(p.d)} ${pad(p.h)}:${pad(p.mi)}`
}

export function parseTimeInput(input: string, opts?: { endOfDay?: boolean }): number {
	const raw = String(input ?? '').trim()
	const s = raw.toLowerCase()
	const tz = activeTimezone()
	const fail = (): never => {
		throw new UserError(`Could not understand time "${raw}". ${FORMATS}`)
	}
	if (!s) return fail()
	const nowMs = Date.now()
	const dayBound = (y: number, mo: number, d: number): number => {
		// normalise overflow (e.g. day 0) through UTC date arithmetic
		const n = new Date(Date.UTC(y, mo - 1, d))
		const yy = n.getUTCFullYear(), mm = n.getUTCMonth() + 1, dd = n.getUTCDate()
		return Math.floor((opts?.endOfDay ? zonedToMs(yy, mm, dd, 23, 59, 59, tz) : zonedToMs(yy, mm, dd, 0, 0, 0, tz)) / 1000)
	}

	if (/^\d+(\.\d+)?$/.test(s)) {
		const n = Number(s)
		return Math.floor(n > 1e11 ? n / 1000 : n)
	}
	if (s === 'now') return Math.floor(nowMs / 1000)
	if (s === 'today' || s === 'yesterday') {
		const p = partsAt(nowMs, tz)
		return dayBound(p.y, p.mo, p.d - (s === 'yesterday' ? 1 : 0))
	}
	const rel = /^(\d+)\s*(s|sec|m|min|h|hr|d|w)$/.exec(s)
	if (rel) {
		const n = Number(rel[1])
		const unit: Record<string, number> = { s: 1, sec: 1, m: 60, min: 60, h: 3600, hr: 3600, d: 86400, w: 604800 }
		return Math.floor(nowMs / 1000) - n * unit[rel[2]!]!
	}
	if (s === 'last week') return Math.floor(nowMs / 1000) - 604800

	const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ t](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?\s*(z|[+-]\d{2}:?\d{2})?$/.exec(s)
	if (!m) return fail()
	const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
	if (mo < 1 || mo > 12 || d < 1 || d > 31) return fail()
	const chk = new Date(Date.UTC(y, mo - 1, d))
	if (chk.getUTCMonth() !== mo - 1) return fail()
	if (m[4] === undefined) {
		if (m[7]) return fail()
		return dayBound(y, mo, d)
	}
	const [h, mi, sec] = [Number(m[4]), Number(m[5]), Number(m[6] ?? 0)]
	if (h > 23 || mi > 59 || sec > 59) return fail()
	if (m[7]) {
		const z = m[7]
		let off = 0
		if (z !== 'z') {
			const sign = z[0] === '-' ? -1 : 1
			const digits = z.slice(1).replace(':', '')
			off = sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4))) * 60000
		}
		return Math.floor((Date.UTC(y, mo - 1, d, h, mi, sec) - off) / 1000)
	}
	return Math.floor(zonedToMs(y, mo, d, h, mi, sec, tz) / 1000)
}
