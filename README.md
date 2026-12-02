# wa-mcp

A **WhatsApp MCP server in a single executable.** Link your WhatsApp account once, then let Claude, Codex, Cursor or any MCP client read, search, send and analyse your messages, by **name or phone number**, never by JID.

Built on [Baileys](https://github.com/WhiskeySockets/Baileys) (WhatsApp Web multi-device protocol), Bun and SQLite. No Docker, no Node install, no browser automation.

## Features

- **One file, any machine**: Linux, macOS, Windows (x64 and arm64). Data lives in one folder (`~/.wa-mcp`).
- **Setup page** with live QR, pairing-code login, status, copy-paste client config.
- **Full history in SQLite** with full-text search, groups, contacts, reactions, edits, deletes, media.
- **People, not JIDs**: say `"Mom"`, `"+91 98765 43210"`, `"the design group"` or your own aliases.
- **Mentions**: get everything where you were @mentioned, replied to, or a keyword matched.
- **Webhooks** with HMAC signatures, retries and a delivery log; **rules** that fire webhooks on mentions or keywords.
- **AI analysis** (summaries, action items, decisions, sentiment...) through your local **Codex** login, or return the transcript to your MCP client.
- **Scheduled analyses** (cron) that deliver results to a webhook.
- Works over **HTTP** (one daemon, many clients) or **stdio** (bridges to the daemon automatically).
- **Autostart** as a systemd user service, LaunchAgent or Windows scheduled task.
- Outgoing rate limiting to reduce ban risk.

## Quick start

1. Download the binary for your platform from the releases page (or [build it](#building-from-source)) and make it executable:
   ```sh
   chmod +x wa-mcp-linux-x64 && mv wa-mcp-linux-x64 ~/.local/bin/wa-mcp
   ```
2. Run it:
   ```sh
   wa-mcp
   ```
   A QR code appears in the terminal and the setup page opens at <http://127.0.0.1:7777>.
3. On your phone: **WhatsApp > Settings > Linked devices > Link a device**, scan the QR (or use a pairing code: `wa-mcp pair 919876543210`).
4. Paste the MCP config for your client (setup page, or `wa-mcp config`).

## Connecting clients

Run `wa-mcp config [claude-code|claude-desktop|codex|cursor]` for snippets with the right absolute paths for your install. Examples:

**Claude Code**
```sh
claude mcp add --transport http wa-mcp http://127.0.0.1:7777/mcp
# or stdio (starts on demand, shares the running daemon's session):
claude mcp add wa-mcp -- /path/to/wa-mcp stdio
```

**Claude Desktop** (`claude_desktop_config.json`)
```json
{ "mcpServers": { "wa-mcp": { "command": "/path/to/wa-mcp", "args": ["stdio"] } } }
```

**Codex** (`~/.codex/config.toml`)
```toml
[mcp_servers.wa-mcp]
command = "/path/to/wa-mcp"
args = ["stdio"]
# or: url = "http://127.0.0.1:7777/mcp"
```

**Cursor** (`~/.cursor/mcp.json`)
```json
{ "mcpServers": { "wa-mcp": { "url": "http://127.0.0.1:7777/mcp" } } }
```

> **One session only.** WhatsApp allows one connection per linked device, so only one process may hold it. `wa-mcp stdio` detects a running daemon and acts as a transparent stdio-to-HTTP bridge; without a daemon it runs standalone. A lock file (`<data dir>/wa-mcp.lock`) prevents two servers from fighting over the session.

## Identifying people and chats

Every tool that takes a person or chat accepts a **phone number** (`+919876543210`, `98765 43210`, using your default country code), a **contact or group name** (exact, or unique partial match for reading), or an **alias** you define (`wa_alias_set "boss" -> Priya Sharma`). Ambiguous names return the candidates instead of guessing. Sending is strict by default (`fuzzy_send` setting).

## Webhooks

Create webhooks from your AI client (`wa_webhook_create`) or let rules/schedules target them. Each delivery is a JSON POST with headers `X-WA-MCP-Event`, `X-WA-MCP-Delivery` and `X-WA-MCP-Timestamp` and `X-WA-MCP-Signature: sha256=<hex>`, where the signature is `HMAC_SHA256(secret, timestamp + "." + rawBody)`. Failed deliveries are retried with backoff. View them on the setup page or with `wa_webhook_deliveries`.

Verify a signature (Node):
```js
import { createHmac, timingSafeEqual } from 'node:crypto'
function verify(rawBody, timestamp, header, secret) {
  const expected = 'sha256=' + createHmac('sha256', secret).update(timestamp + '.' + rawBody).digest('hex')
  return header.length === expected.length && timingSafeEqual(Buffer.from(header), Buffer.from(expected))
}
```
Python:
```python
import hmac, hashlib
def verify(raw_body: bytes, timestamp: str, header: str, secret: str) -> bool:
    expected = "sha256=" + hmac.new(secret.encode(), timestamp.encode() + b"." + raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(header, expected)
```

## AI analysis with Codex

Install the [Codex CLI](https://github.com/openai/codex) and run `codex login` once. wa-mcp then runs `codex exec` locally for `wa_analyze_messages` and scheduled analyses, using your subscription (no API keys stored here). Without Codex, set `ai_provider` to `client` and the tool returns the transcript for your MCP client's model to analyse. The setup page shows Codex status.

## Tools

| Area | Tools |
|---|---|
| Connection | `wa_status`, `wa_connect`, `wa_logout`, `wa_check_number` |
| Read | `wa_list_chats`, `wa_get_messages`, `wa_get_message`, `wa_search_messages`, `wa_fetch_history`, `wa_export_chat`, `wa_download_media`, `wa_chat_stats` |
| Mentions | `wa_get_mentions`, `wa_mark_mentions_read`, `wa_mark_read` |
| Send | `wa_send_text`, `wa_send_media`, `wa_send_location`, `wa_send_contact`, `wa_send_poll`, `wa_react`, `wa_edit_message`, `wa_delete_message` |
| People | `wa_resolve`, `wa_find_contact`, `wa_get_profile`, `wa_contact_rename`, `wa_block`, `wa_alias_set`, `wa_alias_list`, `wa_alias_delete` |
| Groups | `wa_list_groups`, `wa_find_group`, `wa_get_group`, `wa_group_create`, `wa_group_participants`, `wa_group_update`, `wa_group_invite_link`, `wa_group_leave` |
| Webhooks | `wa_webhook_create`, `wa_webhook_list`, `wa_webhook_update`, `wa_webhook_delete`, `wa_webhook_test`, `wa_webhook_deliveries`, `wa_webhook_retry` |
| Rules | `wa_rule_create`, `wa_rule_list`, `wa_rule_update`, `wa_rule_delete` |
| AI | `wa_analyze_messages`, `wa_get_analysis`, `wa_list_analyses`, `wa_schedule_create`, `wa_schedule_list`, `wa_schedule_run`, `wa_schedule_delete` |
| Settings | `wa_get_settings`, `wa_update_settings` |

## Commands

```
wa-mcp                     start + QR on first run
wa-mcp serve               daemon (HTTP /mcp + setup page + WhatsApp)
wa-mcp stdio               MCP over stdio (bridge or standalone)
wa-mcp status              connection state
wa-mcp pair <phone>        pairing-code login
wa-mcp logout              unlink this device
wa-mcp config [client]     MCP config snippets (--show-token to print the access token)
wa-mcp service install|uninstall|status
wa-mcp version | help
```
Flags: `--data-dir <dir>`, `--port <n>`, `--host <h>`, `--no-open`, `--token <t>`.

## Configuration

Environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `WA_MCP_DATA_DIR` | `~/.wa-mcp` | database, session, media |
| `WA_MCP_PORT` | `7777` | HTTP port |
| `WA_MCP_HOST` | `127.0.0.1` | bind address |
| `WA_MCP_LOG_LEVEL` | `info` | pino level (logs go to stderr) |
| `WA_MCP_REQUIRE_TOKEN` | unset | `1` = require the access token even on loopback |
| `WA_MCP_TOKEN` | generated | override the access token |

Settings (change with `wa_update_settings`): `default_country_code`, `timezone`, `media_auto_download`, `media_max_mb`, `retention_days` (hourly pruning of old messages), `store_raw`, `mention_keywords`, `ai_provider`, `ai_model`, `codex_path`, `send_rate_per_minute`, `fuzzy_send`.

**Security.** By default the server listens on `127.0.0.1` only, rejects requests with foreign `Host`/`Origin` headers (DNS-rebinding protection), and needs no token. If you bind to another address (`--host 0.0.0.0`) or set `WA_MCP_REQUIRE_TOKEN=1`, `/mcp` and `/api/*` require `Authorization: Bearer <token>` (a random token is generated on first run: `wa-mcp config --show-token`). Anyone who can call the MCP endpoint can read and send your messages, so keep it private.

## Running as a service

```sh
wa-mcp service install     # systemd --user (Linux), LaunchAgent (macOS), Task Scheduler (Windows)
wa-mcp service status
wa-mcp service uninstall
```
On Linux run `loginctl enable-linger $USER` to keep it running when you are logged out; logs via `journalctl --user -u wa-mcp -f`.

## Building from source

Requires [Bun](https://bun.sh) 1.3+.
```sh
bun install
bun test
bun run build                                  # current platform -> dist/
bun run scripts/build.ts --target all          # all platforms + dist/SHA256SUMS
bun run src/index.ts                           # run without compiling
```

## Disclaimer

wa-mcp is an **unofficial** client and is not affiliated with or endorsed by WhatsApp or Meta. Automating a personal WhatsApp account may violate WhatsApp's Terms of Service and can lead to the account being restricted or banned. Do not use it for spam or bulk messaging, keep send rates low, and use it responsibly and only with data you are entitled to access.
