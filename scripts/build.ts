/** Build single-file executables: `bun run scripts/build.ts [--target all|current|<list>]` */
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dir, '..')
const dist = join(root, 'dist')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }

const ALL = ['bun-linux-x64', 'bun-linux-arm64', 'bun-darwin-x64', 'bun-darwin-arm64', 'bun-windows-x64', 'bun-windows-arm64', 'bun-linux-x64-musl', 'bun-linux-arm64-musl']

function currentTarget(): string {
	const os = process.platform === 'win32' ? 'windows' : process.platform
	return `bun-${os}-${process.arch}`
}

function outName(target: string): string {
	const [, os, arch, libc] = target.split('-')
	return `wa-mcp-${os}-${arch}${libc ? '-' + libc : ''}${os === 'windows' ? '.exe' : ''}`
}

const argIdx = process.argv.indexOf('--target')
const arg = argIdx >= 0 ? (process.argv[argIdx + 1] ?? 'current') : 'current'
const targets = arg === 'all' ? ALL : arg === 'current' ? [currentTarget()] : arg.split(',').map(t => (t.startsWith('bun-') ? t : `bun-${t}`))

mkdirSync(dist, { recursive: true })
const failed: string[] = []
for (const target of targets) {
	const outfile = join(dist, outName(target))
	console.log(`building ${target} -> ${outfile}`)
	const r = Bun.spawnSync(['bun', 'build', '--compile', '--minify', '--sourcemap=none', `--target=${target}`, `--define=__WA_MCP_VERSION__=${JSON.stringify(pkg.version)}`, `--outfile=${outfile}`, join(root, 'src/index.ts')], { cwd: root, stdout: 'inherit', stderr: 'inherit' })
	if (r.exitCode !== 0) {
		console.error(`FAILED: ${target}`)
		failed.push(target)
	}
}

const sums: string[] = []
for (const f of readdirSync(dist).filter(f => f.startsWith('wa-mcp-')).sort()) {
	sums.push(`${createHash('sha256').update(readFileSync(join(dist, f))).digest('hex')}  ${f}`)
}
writeFileSync(join(dist, 'SHA256SUMS'), sums.join('\n') + '\n')
console.log(sums.join('\n'))
if (failed.length) {
	console.error(`Failed targets: ${failed.join(', ')}`)
	process.exit(1)
}
