import { expect, test } from 'bun:test'
import { parseLoginOutput, parseModelCatalog, stripAnsi } from '../src/ai/codex-auth.ts'

const DEVICE = `WARNING: proceeding\n\nWelcome to Codex [v\x1b[90m0.171.0\x1b[0m]\nFollow these steps to sign in with ChatGPT using device code authorization:\n\n1. Open this link in your browser and sign in to your account\n   \x1b[94mhttps://auth.openai.com/codex/device\x1b[0m\n\n2. Enter this one-time code \x1b[90m(expires in 15 minutes)\x1b[0m\n   \x1b[94mF7ZG-7RJ68\x1b[0m\n`
const BROWSER = `Starting local login server on http://localhost:1455.\nIf your browser did not open, navigate to this URL to authenticate:\n\nhttps://auth.openai.com/oauth/authorize?response_type=code&client_id=app_x&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&state=abc\n\nOn a remote or headless machine? Use \`codex login --device-auth\` instead.\n`

test('stripAnsi', () => {
	expect(stripAnsi('\x1b[94mhi\x1b[0m')).toBe('hi')
})

test('parse device-auth output', () => {
	expect(parseLoginOutput(DEVICE, 'device')).toEqual({ url: 'https://auth.openai.com/codex/device', code: 'F7ZG-7RJ68' })
	expect(parseLoginOutput('Follow these steps\n', 'device')).toEqual({ url: null, code: null })
})

test('parse browser login output', () => {
	const r = parseLoginOutput(BROWSER, 'browser')
	expect(r.url).toStartWith('https://auth.openai.com/oauth/authorize?')
	expect(r.url).toEndWith('state=abc')
	expect(r.code).toBeNull()
})

test('parse model catalog: visible models only, reasoning levels', () => {
	const models = parseModelCatalog({
		models: [
			{ slug: 'a', display_name: 'A', description: 'fast', default_reasoning_level: 'low', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }], visibility: 'list' },
			{ slug: 'hidden', visibility: 'hide' },
			{ slug: 'b', supported_reasoning_levels: ['medium'] },
			{ nope: true }
		]
	})
	expect(models).toEqual([
		{ slug: 'a', name: 'A', description: 'fast', default_reasoning: 'low', reasoning_levels: ['low', 'high'] },
		{ slug: 'b', name: 'b', description: null, default_reasoning: null, reasoning_levels: ['medium'] }
	])
	expect(parseModelCatalog({})).toEqual([])
})
