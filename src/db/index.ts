import { Database } from 'bun:sqlite'
import { ensureDirs } from '../config.ts'
import { MIGRATIONS } from './schema.ts'

let _db: Database | null = null

/** Open (or create) the database and run pending migrations. Pass ':memory:' in tests. */
export function openDb(file?: string): Database {
	if (_db) return _db
	const path = file ?? ensureDirs().db
	const db = new Database(path, { create: true, strict: true })
	db.run('PRAGMA journal_mode = WAL')
	db.run('PRAGMA synchronous = NORMAL')
	db.run('PRAGMA foreign_keys = ON')
	db.run('PRAGMA busy_timeout = 5000')
	migrate(db)
	_db = db
	return db
}

/** The shared database handle. Throws if openDb() was not called yet. */
export function db(): Database {
	if (!_db) throw new Error('Database not opened — call openDb() first')
	return _db
}

export function closeDb() {
	_db?.close()
	_db = null
}

function migrate(db: Database) {
	const row = db.query('PRAGMA user_version').get() as { user_version: number }
	const current = row.user_version
	for (let i = current; i < MIGRATIONS.length; i++) {
		db.transaction(() => {
			db.exec(MIGRATIONS[i]!)
			db.exec(`PRAGMA user_version = ${i + 1}`)
		})()
	}
}

/** Current time helpers */
export const nowMs = () => Date.now()
export const nowSec = () => Math.floor(Date.now() / 1000)
