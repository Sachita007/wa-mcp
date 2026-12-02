import { expect, test } from 'bun:test'
import { parseArgs } from '../src/cli/args.ts'

test('status --json sets the json flag', () => {
	const a = parseArgs(['status', '--json'])
	expect(a.command).toBe('status')
	expect(a.flags.json).toBe(true)
	expect(a.errors).toEqual([])
})

test('json defaults to false', () => {
	expect(parseArgs(['status']).flags.json).toBe(false)
})

test('--json combines with other flags in any order', () => {
	const a = parseArgs(['--json', '--port=8123', 'status', '--data-dir', '/tmp/x'])
	expect(a.command).toBe('status')
	expect(a.flags).toMatchObject({ json: true, port: 8123, dataDir: '/tmp/x' })
})
