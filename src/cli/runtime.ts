import { resolve } from 'node:path'
import { APP_VERSION, readInstallDefaults } from '../config.ts'

declare const __WA_MCP_VERSION__: string | undefined

/** Version, optionally injected at build time with --define. */
export function appVersion(): string {
	return typeof __WA_MCP_VERSION__ !== 'undefined' && __WA_MCP_VERSION__ ? __WA_MCP_VERSION__ : APP_VERSION
}

/** True inside a `bun build --compile` binary (embedded filesystem entrypoint). */
export function isCompiledMain(main: string = Bun.main): boolean {
	return main.startsWith('/$bunfs/') || main.startsWith('B:/~BUN/') || main.startsWith('B:\\~BUN\\') || /^[A-Za-z]:[\\/]~BUN[\\/]/.test(main)
}

export interface SelfCommand {
	command: string
	args: string[]
	compiled: boolean
}

/** How to invoke this program again: the compiled binary itself, or `bun run <abs src/index.ts>` in dev. */
export function selfCommand(opts: { compiled?: boolean; execPath?: string; main?: string } = {}): SelfCommand {
	const compiled = opts.compiled ?? isCompiledMain()
	const execPath = opts.execPath ?? process.execPath
	if (compiled) return { command: execPath, args: [], compiled }
	return { command: execPath, args: ['run', resolve(opts.main ?? Bun.main)], compiled }
}

let customDataDir = !!process.env.WA_MCP_DATA_DIR || !!readInstallDefaults().data_dir
/** Remember that the user chose a non-default data dir (so generated client configs carry it). */
export function markDataDirCustom() {
	customDataDir = true
}
export function dataDirIsCustom(): boolean {
	return customDataDir
}
