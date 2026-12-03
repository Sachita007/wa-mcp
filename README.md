# wa-mcp

A **WhatsApp MCP server in a single executable.** Link your WhatsApp account once, then let Claude, Codex, Cursor or any MCP client read, search, send and analyse your messages, by **name or phone number**, never by JID.

Built on [Baileys](https://github.com/WhiskeySockets/Baileys) (WhatsApp Web multi-device protocol), Bun and SQLite. No Docker, no Node install, no browser automation.

> **Let an AI agent install it:** give your agent (Claude Code, Codex, Cursor...) this link: [`docs/AGENT_SETUP.md`](docs/AGENT_SETUP.md). It installs, sets up start-on-boot and connects itself; you only scan a QR code.
>
> Copy-paste prompt:
> ```
> Install wa-mcp on this machine by following https://github.com/Sachita007/wa-mcp/blob/main/docs/AGENT_SETUP.md
> ```

**Or install it yourself in one line** (needs `git`; Bun is installed automatically):

```sh
# Linux / macOS
curl -fsSL https://raw.githubusercontent.com/Sachita007/wa-mcp/main/scripts/install.sh | bash -s -- --repo https://github.com/Sachita007/wa-mcp --yes
```
```powershell
# Windows (PowerShell)
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/Sachita007/wa-mcp/main/scripts/install.ps1))) -Repo https://github.com/Sachita007/wa-mcp -Yes
```

## Features

- **One file, any machine**: Linux, macOS, Windows (x64 and arm64). Data lives in one folder (`~/.wa-mcp`).
- **Setup page** with live QR, pairing-code login, status, copy-paste client config.
- **Full history in SQLite** with full-text search, groups, contacts, reactions, edits, deletes, media.
- **People, not JIDs**: say `"Mom"`, `"+91 98765 43210"`, `"the design group"` or your own aliases.
- **Mentions**: get everything where you were @mentioned, replied to, or a keyword matched.
- **Webhooks** with HMAC signatures, retries and a delivery log; **rules** that fire webhooks on mentions or keywords.
- **AI analysis** (summaries, action items, decisions, sentiment...) through your local **Codex** login, or return the transcript to your MCP client.
- **Scheduled analyses** at any interval ("every 15m") or cron time; every analysis, manual or scheduled, is saved and can be sent to a webhook.
- Works over **HTTP** (one daemon, many clients) or **stdio** (bridges to the daemon automatically).
- **Start on boot** on Linux (systemd), macOS (LaunchAgent) and Windows (Startup launcher).
- Outgoing rate limiting to reduce ban risk.

## Install

One command per OS, run from a clone of this repo. The installer builds the binary, adds it to your `PATH`, sets up start-on-boot and waits until the server answers.

| | Linux | macOS | Windows |
|---|---|---|---|
| Prerequisites | `git`, `curl` | `git` (Xcode CLT) | `git`, PowerShell 5.1+ |
| Bun 1.3+ | auto-installed (asks first; `--yes` skips) | same | same |
| Binary | `~/.local/bin/wa-mcp` | `~/.local/bin/wa-mcp` | `%LOCALAPPDATA%\Programs\wa-mcp\wa-mcp.exe` |
| Data dir | `~/.wa-mcp` | `~/.wa-mcp` | `%USERPROFILE%\.wa-mcp` |
| Start on boot | systemd user unit | LaunchAgent | Startup-folder launcher |

Installer options: `--repo <git-url>` (clone to `~/.local/share/wa-mcp/src` and build), `--binary <path>` (install a prebuilt binary), `--prefix <dir>`, `--data-dir <dir>`, `--port <n>`, `--no-service`, `--yes` (non-interactive), `--uninstall` (+ `--purge` to delete data). The chosen `--data-dir`/`--port` are remembered (in `~/.config/wa-mcp/defaults.json`, Windows `%APPDATA%\wa-mcp\defaults.json`), so later `wa-mcp` commands and `--uninstall` need no flags. On Windows the same options are PowerShell parameters: `-Repo`, `-Binary`, `-Prefix`, `-DataDir`, `-Port`, `-NoService`, `-Yes`, `-Uninstall`, `-Purge`.

The installer ends with machine-readable lines (used by agents):
```
WA_MCP_BIN=...  WA_MCP_SETUP_URL=http://127.0.0.1:7777/  WA_MCP_MCP_URL=http://127.0.0.1:7777/mcp
WA_MCP_LINKED=true|false  WA_MCP_SERVICE=installed|skipped|failed
```

### Linux

```sh
git clone https://github.com/Sachita007/wa-mcp ~/.local/share/wa-mcp/src && cd ~/.local/share/wa-mcp/src
./scripts/install.sh
```
What happens: stops any running instance, builds `wa-mcp`, installs it to `~/.local/bin`, adds that to `PATH`, runs `wa-mcp service install` (systemd user unit, enabled and started, plus `loginctl enable-linger`), waits for `http://127.0.0.1:7777/health`, prints your client config.

Where things live:

| What | Path |
|---|---|
| Binary | `~/.local/bin/wa-mcp` |
| Data (DB, session, media) | `~/.wa-mcp` |
| Service file | `~/.config/systemd/user/wa-mcp.service` |
| Logs | `journalctl --user -u wa-mcp -f` |

**Headless server / remote machine.** No browser there? Either:
- Tunnel the setup page: `ssh -L 7777:127.0.0.1:7777 you@host`, then open <http://127.0.0.1:7777/> locally and scan the QR; or
- Use a pairing code (run on the server, phone number with country code):
  ```sh
  wa-mcp pair 919876543210
  ```
  Then on the phone: WhatsApp > Settings > Linked devices > Link a device > **Link with phone number instead** and enter the printed code. It works whether or not the service is running. (Same thing over HTTP: `curl -s -X POST http://127.0.0.1:7777/api/pair -H 'content-type: application/json' -d '{"phone":"919876543210"}'`.)

### macOS

```sh
git clone https://github.com/Sachita007/wa-mcp ~/.local/share/wa-mcp/src && cd ~/.local/share/wa-mcp/src
./scripts/install.sh
```
What happens: same as Linux, plus the installer removes the quarantine attribute and ad-hoc codesigns the binary (required on Apple Silicon, otherwise the process is `killed: 9`). The service is a LaunchAgent.

| What | Path |
|---|---|
| Binary | `~/.local/bin/wa-mcp` |
| Data | `~/.wa-mcp` |
| Service file | `~/Library/LaunchAgents/com.wa-mcp.plist` |
| Logs | `~/.wa-mcp/wa-mcp.log` |

**Gatekeeper.** If you download a prebuilt binary instead of building, macOS may block it. Fix:
```sh
xattr -d com.apple.quarantine ./wa-mcp-darwin-arm64
codesign --force --sign - ./wa-mcp-darwin-arm64
./scripts/install.sh --binary ./wa-mcp-darwin-arm64
```
Add `~/.local/bin` to `PATH` if your shell was already open (`exec zsh`).

### Windows

PowerShell (no admin needed):
```powershell
git clone https://github.com/Sachita007/wa-mcp $env:LOCALAPPDATA\wa-mcp\src
cd $env:LOCALAPPDATA\wa-mcp\src
Set-ExecutionPolicy -Scope Process Bypass
.\scripts\install.ps1
# or, without changing the policy:
powershell -ExecutionPolicy Bypass -File scripts\install.ps1
```
What happens: same as Linux; the launcher `wa-mcp.vbs` is placed in your Startup folder (`shell:startup`) so it runs hidden at logon. The installer adds the install dir to your user `PATH`; open a new terminal afterwards.

| What | Path |
|---|---|
| Binary | `%LOCALAPPDATA%\Programs\wa-mcp\wa-mcp.exe` |
| Data | `%USERPROFILE%\.wa-mcp` |
| Startup launcher | `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\wa-mcp.vbs` |
| Logs | `<data dir>\wa-mcp.log` |

**SmartScreen.** A downloaded `wa-mcp.exe` may show "Windows protected your PC": click **More info > Run anyway**, or unblock it first: `Unblock-File .\wa-mcp.exe`. Binaries built by the installer are not affected.

### Link WhatsApp

1. Open <http://127.0.0.1:7777/> (the installer prints it; first run opens it if a browser is available).
2. On your phone: **WhatsApp > Settings > Linked devices > Link a device**, scan the QR, or choose a pairing code on the page.
3. Check:
   ```sh
   wa-mcp status
   wa-mcp status --json     # {"running":true,"linked":true,"state":"open",...}
   ```
4. Connect your AI client: `wa-mcp config` (see [Connecting clients](#connecting-clients)).

### Update

```sh
cd ~/.local/share/wa-mcp/src && git pull && ./scripts/install.sh --yes      # Windows: git pull; .\scripts\install.ps1 -Yes
```
Re-running the installer is safe: it stops the old instance, replaces the binary and restarts the service. Your data and WhatsApp link are kept.

### Uninstall

```sh
./scripts/install.sh --uninstall            # keeps ~/.wa-mcp
./scripts/install.sh --uninstall --purge    # also deletes all data (messages, session)
```
Windows: `.\scripts\install.ps1 -Uninstall [-Purge]`. To also unlink on the phone side, run `wa-mcp logout` first (or remove the device in WhatsApp > Linked devices).

## Run on a server (Docker)

For a VPS reachable from the internet: run the container on loopback, put nginx (or any TLS proxy) in front,
and turn on the setup-page login.

```sh
docker build -t wa-mcp:local .
mkdir -p deploy/secrets
docker run --rm -i wa-mcp:local hash-password > deploy/secrets/password_hash   # type the password, Enter, Ctrl-D
chmod 600 deploy/secrets/password_hash && sudo chown 1000:1000 deploy/secrets/password_hash   # container user is uid 1000

docker run -d --name wa-mcp --restart unless-stopped --init \
  -p 127.0.0.1:7777:7777 \
  -e WA_MCP_PUBLIC_URL=https://wa.example.com \
  -e WA_MCP_TRUST_PROXY=1 \
  -e WA_MCP_PASSWORD_HASH_FILE=/run/secrets/password_hash \
  -v "$PWD/deploy/secrets/password_hash:/run/secrets/password_hash:ro" \
  -v wa-mcp-data:/data -v wa-mcp-codex:/home/node/.codex \
  wa-mcp:local
```

Or use `deploy/compose.yaml`. Then add `deploy/nginx.conf` as an nginx site and run `certbot --nginx -d wa.example.com`.

- Open `https://wa.example.com`, sign in, scan the QR, and sign in to ChatGPT with the device code.
- The **MCP link** card shows `https://wa.example.com/mcp` and the access token (send as `Authorization: Bearer <token>`).
  "Generate new token" replaces it; update your clients afterwards.
- Volumes: `wa-mcp-data` holds the WhatsApp session and history, `wa-mcp-codex` the Codex sign-in. Back them up.
- Run one container per WhatsApp session.

| Variable | Purpose |
|---|---|
| `WA_MCP_PASSWORD_HASH` / `WA_MCP_PASSWORD_HASH_FILE` | Enables the page login (argon2id hash from `wa-mcp hash-password`) |
| `WA_MCP_PUBLIC_URL` | Public base URL: used for the MCP link and the Secure cookie |
| `WA_MCP_TRUST_PROXY=1` | Use the proxy's `X-Real-IP` for login rate limiting (5 failures / 15 min per IP, 30 overall) |

Signing out of the page ends every session.

## Start on boot

`wa-mcp service install` (run by the installer unless you pass `--no-service`) registers the daemon `wa-mcp serve --no-open` with your OS. The service carries the installer's `PATH`, so `codex` is found.

| OS | Mechanism | Starts | File | Logs |
|---|---|---|---|---|
| Linux | systemd **user** unit, enabled + started; `loginctl enable-linger $USER` | at boot, even with nobody logged in | `~/.config/systemd/user/wa-mcp.service` | `journalctl --user -u wa-mcp -f` |
| macOS | LaunchAgent (`RunAtLoad` + `KeepAlive`) | at login | `~/Library/LaunchAgents/com.wa-mcp.plist` | `<data dir>/wa-mcp.log` |
| Windows | hidden launcher `wa-mcp.vbs` in the Startup folder | at logon, no console window, no admin | `shell:startup\wa-mcp.vbs` | `<data dir>\wa-mcp.log` |

Check / disable:
```sh
wa-mcp service status
wa-mcp service uninstall
# Linux extras
systemctl --user status wa-mcp
systemctl --user restart wa-mcp
# macOS extras
launchctl list | grep wa-mcp
```

**No systemd** (WSL without systemd, Alpine/OpenRC, containers): run `wa-mcp serve --no-open` under your own init. Examples: `nohup wa-mcp serve --no-open >> ~/.wa-mcp/wa-mcp.log 2>&1 &`, an OpenRC/runit service, or a cron line `@reboot /home/you/.local/bin/wa-mcp serve --no-open >> /home/you/.wa-mcp/wa-mcp.log 2>&1`.

## Connecting clients

Run `wa-mcp config [claude-code|claude-desktop|codex|cursor]` for snippets with the right absolute paths for your install. Examples:

**Claude Code**
```sh
claude mcp add --transport http --scope user wa-mcp http://127.0.0.1:7777/mcp
# or stdio (starts on demand, shares the running daemon's session):
claude mcp add --scope user wa-mcp -- /path/to/wa-mcp stdio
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

**AI analysis results** arrive as the `analysis.completed` event after **every** Codex analysis: manual (`wa_analyze_messages`, `wa_find_my_tasks`) and scheduled. Subscribe a webhook with `events: ["analysis.completed"]` (or `["*"]`) to get all of them, or pass `webhook: "<name>"` to an analysis or schedule to send that one only to that webhook. Payload: `{ source: "manual"|"schedule", schedule?, type, chat, range, message_count, analysis_id, result }`.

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

wa-mcp runs analyses with the [Codex CLI](https://github.com/openai/codex) (`npm i -g @openai/codex`) on your **ChatGPT subscription**: no API key, nothing stored by wa-mcp.

**Sign in** from the setup page (`http://127.0.0.1:7777/` → *AI analysis* → **Sign in with ChatGPT**): it shows a link and a one-time code; open the link on any device, sign in, enter the code. (Same as `codex login --device-auth`. "Sign in with a browser on this computer" uses the normal `codex login` flow.) From an MCP client: `wa_codex_login`, then `wa_ai_status`.

**Model and reasoning:** pick them on the setup page (the list comes from your Codex account), or with `wa_ai_models` / `wa_set_ai_model`. Default = Codex's default.

**What to analyse** is chosen per call: which chat (group/person by name or number), time range, optional sender, and the type:

| type | finds |
|---|---|
| `summary` | what was discussed, key points |
| `action_items` | all tasks with owner, due date, status |
| `my_tasks` | what others are waiting on **you** for: requests to you, your promises, unanswered questions to you |
| `decisions`, `open_questions`, `topics`, `sentiment`, `per_person` | as named |
| `custom` | anything you ask in `prompt` |

`wa_find_my_tasks` sweeps several chats at once (default: the most active chats where you were mentioned, last 7 days) and returns one list of open items. Add `mention_keywords` (e.g. your nickname) so it recognises you. **Scheduled analyses** run any type automatically, at **any interval** or at clock times:

| You say | Schedule |
|---|---|
| "every 15 minutes, action items in Team group" | `every: "15m"`, analyses only messages since the previous run |
| "every 2 hours, summary of Family" | `every: "2h"` |
| "every 45 min, custom: any complaints from customers?" in Support | `every: "45m"`, `type: "custom"`, `prompt: ...` |
| "weekdays at 9:00, my_tasks across all chats for the last day" | `cron: "0 9 * * 1-5"`, `range: "24h"`, no chat |
| "Sundays 20:00, weekly topics in Office" | `cron: "0 20 * * 0"`, `range: "7d"` |

Every run is **saved in SQLite** (`wa_list_analyses` with `schedule: "<name>"`, `wa_get_analysis`) and sent as an `analysis.completed` webhook. Runs with no new messages are skipped. Pause, resume or change one with `wa_schedule_update`; `wa_schedule_list` shows the next run, last status and number of saved results; `wa_schedule_run` runs one now.

Without Codex, set `ai_provider` to `client`: the tools return the transcript and your MCP client's own model does the analysis.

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
| AI | `wa_analyze_messages`, `wa_find_my_tasks`, `wa_ai_status`, `wa_codex_login`, `wa_codex_logout`, `wa_ai_models`, `wa_set_ai_model`, `wa_get_analysis`, `wa_list_analyses`, `wa_schedule_create`, `wa_schedule_update`, `wa_schedule_list`, `wa_schedule_run`, `wa_schedule_delete` |
| Settings | `wa_get_settings`, `wa_update_settings` |

## Commands

```
wa-mcp                     start + QR on first run
wa-mcp serve               daemon (HTTP /mcp + setup page + WhatsApp)
wa-mcp stdio               MCP over stdio (bridge or standalone)
wa-mcp status [--json]     connection state
wa-mcp pair <phone>        pairing-code login
wa-mcp stop                stop a running server (a service may restart it; use `service uninstall` to disable)
wa-mcp logout              unlink this device
wa-mcp config [client]     MCP config snippets (--show-token to print the access token)
wa-mcp service install|uninstall|status   (install saves --data-dir/--port as defaults; uninstall --forget clears them)
wa-mcp version | help
```
Flags: `--data-dir <dir>`, `--port <n>`, `--host <h>`, `--no-open`, `--token <t>`, `--show-token`, `--json`.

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

Settings (change with `wa_update_settings`): `default_country_code`, `timezone`, `media_auto_download`, `media_max_mb`, `retention_days` (hourly pruning of old messages), `store_raw`, `mention_keywords`, `ai_provider`, `ai_model`, `ai_reasoning_effort`, `codex_path`, `send_rate_per_minute`, `fuzzy_send`.

**Security.** By default the server listens on `127.0.0.1` only, rejects requests with foreign `Host`/`Origin` headers (DNS-rebinding protection), and needs no token. If you bind to another address (`--host 0.0.0.0`) or set `WA_MCP_REQUIRE_TOKEN=1`, `/mcp` and `/api/*` require `Authorization: Bearer <token>` (a random token is generated on first run: `wa-mcp config --show-token`). Anyone who can call the MCP endpoint can read and send your messages, so keep it private.

## Troubleshooting

| Symptom | Fix |
|---|---|
| "Port 7777 is already in use" | Another process (or a second wa-mcp) holds it. Install with `--port 7788` (`-Port 7788`), or stop the other process. Update your client URLs to the new port. |
| QR never appears / error 428 | Linked-device identity is chosen automatically with a fallback. Check logs (below), make sure the machine can reach `web.whatsapp.com`, update wa-mcp, and retry. |
| `connectionReplaced` | Another wa-mcp or device is using the same session. Run only one wa-mcp per account and data dir: `wa-mcp service status`, stop stray `wa-mcp serve` processes. |
| Logged out on the phone | `wa-mcp logout`, then link again on the setup page. |
| "Codex not found" when running as a service | The service has a minimal environment. Re-run the installer from a shell where `codex` works, or set `codex_path` to its absolute path with `wa_update_settings`. |
| macOS `killed: 9` | Binary is unsigned: `codesign --force --sign - ~/.local/bin/wa-mcp` (and `xattr -d com.apple.quarantine` it). |
| Windows SmartScreen | See [Windows](#windows). |
| `wa-mcp: command not found` | Open a new terminal; or add `~/.local/bin` (Windows: the install dir) to `PATH`. |
| Pairing code error | Use the full number with country code, digits only. If already linked, `wa-mcp logout` first. |

Logs: Linux `journalctl --user -u wa-mcp -f`; macOS `~/.wa-mcp/wa-mcp.log`; Windows `%USERPROFILE%\.wa-mcp\wa-mcp.log` (adjust if you used `--data-dir`). Raise detail with `WA_MCP_LOG_LEVEL=debug`.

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
