import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'

export interface LockInfo {
	pid: number
	port: number | null
	mode: 'daemon' | 'stdio' | 'cli'
	started_at: number
	/** hostname of the writer. A pid only means something on the same host (each container has its own). */
	host?: string
}

export function lockPath(dataDir: string): string {
	return join(dataDir, 'wa-mcp.lock')
}

export function pidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false
	try {
		process.kill(pid, 0)
		return true
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === 'EPERM'
	}
}

export function parseLock(text: string): LockInfo | null {
	try {
		const j = JSON.parse(text) as Partial<LockInfo>
		if (typeof j.pid !== 'number') return null
		return { pid: j.pid, port: typeof j.port === 'number' ? j.port : null, mode: (j.mode as LockInfo['mode']) ?? 'daemon', started_at: j.started_at ?? 0, ...(typeof j.host === 'string' ? { host: j.host } : {}) }
	} catch {
		return null
	}
}

/**
 * A lock is stale when unreadable, its pid is dead (or is us), or it was written on another host.
 * The host check matters in Docker: a lock left in the data volume by a killed container names a pid
 * from that container's namespace, which may be a live, unrelated process in the new one.
 */
export function isStale(info: LockInfo | null, alive: (pid: number) => boolean = pidAlive, selfPid = process.pid, selfHost = hostname()): boolean {
	if (!info) return true
	if (info.host && info.host !== selfHost) return true
	if (info.pid === selfPid) return true
	return !alive(info.pid)
}

export function readLock(dataDir: string): LockInfo | null {
	const p = lockPath(dataDir)
	if (!existsSync(p)) return null
	try {
		return parseLock(readFileSync(p, 'utf8'))
	} catch {
		return null
	}
}

/** Live holder of the lock, or null if free/stale. */
export function liveLock(dataDir: string): LockInfo | null {
	const info = readLock(dataDir)
	return info && !isStale(info) ? info : null
}

/** Try to take the lock. Returns null on success or the live holder. */
export function acquireLock(dataDir: string, mine: Omit<LockInfo, 'pid' | 'started_at'>): LockInfo | null {
	const held = liveLock(dataDir)
	if (held) return held
	writeFileSync(lockPath(dataDir), JSON.stringify({ pid: process.pid, started_at: Date.now(), host: hostname(), ...mine }))
	return null
}

export function releaseLock(dataDir: string) {
	try {
		const info = readLock(dataDir)
		if (!info || info.pid === process.pid) rmSync(lockPath(dataDir), { force: true })
	} catch {}
}
