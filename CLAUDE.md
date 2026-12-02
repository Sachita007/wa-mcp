# wa-mcp

Standalone WhatsApp MCP server: Bun + TypeScript + Baileys 7 + bun:sqlite, compiled to a single executable (`bun build --compile`).

## Rules
- Runtime is **Bun**. Use `bun:sqlite` (never better-sqlite3), `Bun.spawn`, `Bun.serve`. No native addons (must compile to one file for linux/mac/windows x64+arm64).
- Imports use explicit `.ts` extensions (`import { db } from '../db/index.ts'`).
- Logging: `childLogger('mod')` from `src/logger.ts` — writes to **stderr only**. Never `console.log` to stdout (breaks MCP stdio).
- Users never need JIDs. Anything user/AI-facing takes numbers/names/aliases (resolved via `src/resolve`) and returns `PersonView`/`ChatView`/`MessageView` (names + "+<number>", jid only as `id`).
- Errors meant for the user/AI: throw `UserError` from `src/types.ts`.
- Schema lives in `src/db/schema.ts` (append-only migrations). Row types in `src/types.ts` mirror it.
- Settings: `getSetting/setSetting` in `src/settings.ts`. Internal state: `getInternal/setInternal` (e.g. `me`).
- Events: `bus` in `src/events.ts`; WhatsApp core emits after persisting.
- Timestamps: messages use unix **seconds**; bookkeeping columns (`created_at`, `updated_at`) use unix **ms**.

## Layout
src/config.ts paths & constants · src/db schema+open · src/settings.ts · src/events.ts · src/types.ts
src/wa (client, store, normalize, actions) · src/resolve (numbers/names/aliases/time/views)
src/webhooks · src/rules · src/ai (codex exec provider, analyses, schedules, stats)
src/mcp (MCP server + tools) · src/web (setup page) · src/service (autostart install) · src/index.ts (CLI)

## Commands
`bun run typecheck` · `bun test` · `bun run src/index.ts serve` · `bun run build`
