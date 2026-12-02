export interface GlobalFlags {
	dataDir?: string
	port?: number
	host?: string
	noOpen: boolean
	token?: string
	showToken: boolean
	json: boolean
	help: boolean
	forget: boolean
}

export interface ParsedArgs {
	command: string | null
	positionals: string[]
	flags: GlobalFlags
	errors: string[]
}

/** Hand-rolled argv parser (argv WITHOUT the executable/script entries). Supports `--flag value` and `--flag=value`. */
export function parseArgs(argv: string[]): ParsedArgs {
	const flags: GlobalFlags = { noOpen: false, showToken: false, json: false, help: false, forget: false }
	const positionals: string[] = []
	const errors: string[] = []
	const valued = new Set(['--data-dir', '--port', '--host', '--token'])
	for (let i = 0; i < argv.length; i++) {
		let a = argv[i]!
		if (a === '-h') a = '--help'
		if (a === '-v') a = '--version'
		if (!a.startsWith('--')) {
			positionals.push(a)
			continue
		}
		let name = a
		let val: string | undefined
		const eq = a.indexOf('=')
		if (eq > 0) {
			name = a.slice(0, eq)
			val = a.slice(eq + 1)
		}
		if (valued.has(name)) {
			if (val === undefined) {
				val = argv[i + 1]
				if (val === undefined || val.startsWith('--')) {
					errors.push(`${name} needs a value`)
					continue
				}
				i++
			}
			if (name === '--data-dir') flags.dataDir = val
			else if (name === '--host') flags.host = val
			else if (name === '--token') flags.token = val
			else {
				const n = Number(val)
				if (!Number.isInteger(n) || n < 0 || n > 65535) errors.push(`invalid --port: ${val}`)
				else flags.port = n
			}
			continue
		}
		if (name === '--no-open') flags.noOpen = true
		else if (name === '--show-token') flags.showToken = true
		else if (name === '--json') flags.json = true
		else if (name === '--forget') flags.forget = true
		else if (name === '--help') flags.help = true
		else if (name === '--version') positionals.unshift('version')
		else errors.push(`unknown option: ${name}`)
	}
	const command = positionals.length ? positionals.shift()! : null
	return { command, positionals, flags, errors }
}
