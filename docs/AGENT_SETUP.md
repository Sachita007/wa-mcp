# wa-mcp: setup runbook for AI agents

You are an AI coding agent. Follow this file to install `wa-mcp` (WhatsApp MCP server, one executable) on the user's machine, make it start on boot, link WhatsApp, and register it with your own MCP client. The only human step is scanning a QR code (or typing a pairing code on the phone).

> Repository: **https://github.com/Sachita007/wa-mcp** (if you are already inside a checkout of it, skip cloning).

## Rules

- Always pass the non-interactive flag: `--yes` (bash) / `-Yes` (PowerShell). Never wait on a prompt.
- Never print, log or upload message content, the access token (`wa-mcp config --show-token`) or the `<data dir>`. Do not paste them into summaries.
- Run only one wa-mcp per WhatsApp account. Do not start `wa-mcp serve` yourself when the service is installed.
- If `wa-mcp status --json` shows `linked: true` for an account the user did not mention, or `me` differs from their number, **ask before** reinstalling, logging out or purging.
- Do not send WhatsApp messages unless the user explicitly asks.
- Do not run `--purge`/`-Purge` or `wa-mcp logout` without explicit confirmation.

## Step 0: detect the machine

```sh
uname -sm            # Linux / Darwin + x86_64 / aarch64 / arm64
echo "$SHELL"
```
Windows PowerShell:
```powershell
$env:OS; $env:PROCESSOR_ARCHITECTURE; $PSVersionTable.PSVersion
```
Pick the Linux, macOS or Windows commands below. WSL counts as Linux (see the no-systemd note in Troubleshooting).

## Step 1: prerequisites

Only `git` (and `curl` on Linux/macOS) are required. Bun >= 1.3 is installed by the installer when missing.
```sh
git --version && curl --version | head -1        # Linux/macOS
```
```powershell
git --version                                     # Windows
```
If `git` is missing, install it with the OS package manager (`apt install git`, `dnf install git`, `xcode-select --install`, `winget install Git.Git`) or ask the user.

## Step 2: get the source

Already in a checkout of the repo? Use it. Otherwise:

Linux / macOS:
```sh
git clone https://github.com/Sachita007/wa-mcp ~/.local/share/wa-mcp/src && cd ~/.local/share/wa-mcp/src
```
Windows:
```powershell
git clone https://github.com/Sachita007/wa-mcp $env:LOCALAPPDATA\wa-mcp\src
cd $env:LOCALAPPDATA\wa-mcp\src
```
(If the directory exists: `git -C <dir> pull`.) Alternatively skip this step and let the installer clone: `./scripts/install.sh --repo https://github.com/Sachita007/wa-mcp --yes`.

## Step 3: run the installer

Linux / macOS:
```sh
./scripts/install.sh --yes
```
Windows (PowerShell, no admin):
```powershell
powershell -ExecutionPolicy Bypass -File scripts\install.ps1 -Yes
```
Options: `--prefix <dir>`, `--data-dir <dir>`, `--port <n>`, `--no-service`, `--repo <url>`, `--binary <path>` (Windows: `-Prefix -DataDir -Port -NoService -Repo -Binary`). Use `--port` only if 7777 is taken. `--no-service` only if the user declines start-on-boot.
The chosen data dir and port are saved (`~/.config/wa-mcp/defaults.json`, Windows `%APPDATA%\wa-mcp\defaults.json`), so later `wa-mcp status`, `pair`, `config`, `stdio`, and `--uninstall` need no flags. With `--no-service` nothing is saved: pass the same `--data-dir`/`--port` to every command. If you changed the port, use it in every URL below instead of 7777.

What it does: stops any running instance, installs Bun if missing, builds and installs the binary (macOS: removes quarantine and ad-hoc codesigns), adds it to `PATH`, runs `wa-mcp service install`, waits for `http://127.0.0.1:7777/health`, prints `wa-mcp config`.

Start on boot, per OS (set up automatically):

| OS | Mechanism | Starts | Logs |
|---|---|---|---|
| Linux | systemd user unit `~/.config/systemd/user/wa-mcp.service` + `loginctl enable-linger $USER` | at boot | `journalctl --user -u wa-mcp -f` |
| macOS | LaunchAgent `~/Library/LaunchAgents/com.wa-mcp.plist` | at login | `<data dir>/wa-mcp.log` |
| Windows | hidden `wa-mcp.vbs` in `shell:startup` | at logon | `<data dir>\wa-mcp.log` |

## Step 4: verify the install

The installer prints the `wa-mcp config` client snippets, then ends with:
```
WA_MCP_BIN=/home/me/.local/bin/wa-mcp
WA_MCP_SETUP_URL=http://127.0.0.1:7777/
WA_MCP_MCP_URL=http://127.0.0.1:7777/mcp
WA_MCP_LINKED=false
WA_MCP_SERVICE=installed
```
Parse them (`grep '^WA_MCP_'`). Decide:

| Line | Action |
|---|---|
| `WA_MCP_SERVICE=installed` | good |
| `WA_MCP_SERVICE=skipped` | fine only if you passed `--no-service`; else re-run without it |
| `WA_MCP_SERVICE=failed` | see Troubleshooting; the server can still be run manually |
| `WA_MCP_LINKED=true` | skip Step 5 (confirm with the user the right account is linked) |

Then confirm (use the full path from `WA_MCP_BIN` if `wa-mcp` is not on `PATH` yet in this shell):
```sh
curl -fsS http://127.0.0.1:7777/health
wa-mcp status --json
```
```powershell
Invoke-RestMethod http://127.0.0.1:7777/health
wa-mcp status --json
```
Expected:
```
{"ok":true,"app":"wa-mcp","version":"...","data_dir":"...","state":"qr"}
{"running":true,"linked":false,"state":"qr","me":null,"setup_url":"http://127.0.0.1:7777/","mcp_url":"http://127.0.0.1:7777/mcp","data_dir":"...","codex":{"available":false,"logged_in":false}}
```
`state` is `qr` or `logged_out` before linking and `open` after. `running:false` means the daemon is not up: check the service (Troubleshooting).

## Step 5: link WhatsApp (human step)

Skip if `linked` is already `true` for the intended account.

**Desktop (a browser is available).** Open the setup URL for the user and tell them:
- Linux `xdg-open http://127.0.0.1:7777/`, macOS `open http://127.0.0.1:7777/`, Windows `Start-Process http://127.0.0.1:7777/`.
- "On your phone open WhatsApp > Settings > Linked devices > Link a device, then scan the QR code on that page."

**Headless / remote (SSH, server, container).** Ask the user for their phone number with country code (digits only, e.g. `919876543210`). Request a pairing code from the running daemon:
```sh
curl -s -X POST http://127.0.0.1:7777/api/pair -H 'content-type: application/json' -d '{"phone":"<NUMBER>"}'
```
```powershell
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:7777/api/pair -ContentType application/json -Body '{"phone":"<NUMBER>"}'
```
The response is `{"code":"ABCD-EFGH"}`. Relay the 8-character code and say: "On your phone: WhatsApp > Settings > Linked devices > Link a device > Link with phone number instead, then enter the code." Alternatively the user can run `ssh -L 7777:127.0.0.1:7777 <host>` and open the setup page locally. (`wa-mcp pair <number>` does the same through the daemon but blocks until linked, so as an agent prefer the API call, which returns immediately.)

**Wait for linking.** Poll for up to 3 minutes:
```sh
for i in $(seq 1 60); do wa-mcp status --json | grep -q '"linked": *true' && echo linked && break; sleep 3; done
```
```powershell
for ($i = 0; $i -lt 60; $i++) { if ((wa-mcp status --json | Out-String | ConvertFrom-Json).linked) { 'linked'; break }; Start-Sleep 3 }
```
On timeout: the QR/code expires after about a minute. Ask the user whether they scanned it, re-request a code (or reload the setup page for a fresh QR) and poll again. After two failed rounds, go to Troubleshooting. Pairing codes expire; do not retry in a tight loop (WhatsApp rate limits).

## Step 6: register the MCP server with your own client

Use the HTTP URL: the daemon is always running, so no per-client process is needed. Source of truth for exact snippets: `wa-mcp config <claude-code|claude-desktop|codex|cursor>`. If `wa-mcp config` says an access token is required (non-loopback bind), use the snippet it prints. Otherwise:

**Claude Code**
```sh
claude mcp add --transport http --scope user wa-mcp http://127.0.0.1:7777/mcp
claude mcp list
```

**Codex** (`codex mcp add` may not support HTTP URLs in your version; edit the file instead). Append to `~/.codex/config.toml` (Windows: `%USERPROFILE%\.codex\config.toml`) unless a `[mcp_servers.wa-mcp]` block already exists:
```toml
[mcp_servers.wa-mcp]
url = "http://127.0.0.1:7777/mcp"
```
Stdio alternative (uses the binary, bridges to the daemon): `command = "<WA_MCP_BIN>"`, `args = ["stdio"]`.

**Cursor** (`~/.cursor/mcp.json`; Windows `%USERPROFILE%\.cursor\mcp.json`). Merge into the existing JSON, do not overwrite other servers:
```json
{ "mcpServers": { "wa-mcp": { "url": "http://127.0.0.1:7777/mcp" } } }
```

**Claude Desktop** (stdio only; use the binary path from `WA_MCP_BIN`). Config file:
- macOS `~/Library/Application Support/Claude/claude_desktop_config.json`
- Windows `%APPDATA%\Claude\claude_desktop_config.json`
- Linux `~/.config/Claude/claude_desktop_config.json`
```json
{ "mcpServers": { "wa-mcp": { "command": "/absolute/path/to/wa-mcp", "args": ["stdio"] } } }
```
On Windows use `"command": "C:\\Users\\<you>\\AppData\\Local\\Programs\\wa-mcp\\wa-mcp.exe"`.

Tell the user to restart/reload the client if tools do not appear (Claude Code: start a new session; Codex and Cursor: restart).

## Step 7: optional configuration

Ask the user before doing these.
- **AI analysis via Codex:** needs the Codex CLI (`npm i -g @openai/codex`) and a ChatGPT sign-in. Easiest: call the MCP tool `wa_codex_login` (or `POST /api/ai/login` with `{"method":"device"}`), relay the returned link and one-time code to the user, then poll `wa_ai_status` until signed in. The setup page has the same button. Check: `wa-mcp status --json` shows `codex.available` and `codex.logged_in` true. Without Codex, call `wa_update_settings` with `ai_provider: "client"` so analysis returns the transcript to you.
- **Default country code and timezone** (via MCP `wa_update_settings`): e.g. `default_country_code: "91"`, `timezone: "Asia/Kolkata"`. Read current values with `wa_get_settings`. If the service cannot find `codex`, set `codex_path` to its absolute path the same way.

## Step 8: smoke test (read-only)

After the client reloads, via the MCP tools:
1. `wa_status`: expect connection state `open` and the user's name/number.
2. `wa_list_chats` with `limit: 5`: expect a list of chat names.

Do not call `wa_send_*`, `wa_react`, `wa_edit_message`, `wa_delete_message` or group-changing tools unless the user asks. Do not repeat message text back in your report.

## Step 9: report to the user

Use this template:
```
wa-mcp is installed and running.
- Version / binary: <wa-mcp version>, <WA_MCP_BIN>
- Start on boot: <installed|skipped|failed> (<mechanism for this OS>)
- WhatsApp: <linked as NAME (+NUMBER) | not linked yet: open http://127.0.0.1:7777/ and scan the QR>
- MCP: registered as "wa-mcp" in <client> at http://127.0.0.1:7777/mcp (restart <client> to load it)
- Codex analysis: <ready | not installed | needs `codex login`>
- Logs: <OS-specific location>
- Update: git pull in <src dir> and re-run the installer. Uninstall: installer with --uninstall.
```

## Troubleshooting

| Symptom | Check | Fix |
|---|---|---|
| `health` not reachable, `running:false` | `wa-mcp service status`; logs | Linux `systemctl --user restart wa-mcp`; macOS `launchctl kickstart -k gui/$(id -u)/com.wa-mcp`; Windows run `wa-mcp serve --no-open` once to see the error |
| "Port 7777 is already in use" | `ss -ltnp \| grep 7777` / `lsof -i :7777` / `netstat -ano \| findstr 7777` | Re-run installer with `--port 7788` (`-Port 7788`); use the new port in all URLs and client config |
| Installer: Bun install failed | network / proxy | Install Bun manually from bun.sh (>= 1.3), re-run |
| `WA_MCP_SERVICE=failed` on Linux | `systemctl --user status wa-mcp`; `loginctl show-user $USER -p Linger` | Needs a user systemd session; if absent (WSL, container, Alpine) run `nohup wa-mcp serve --no-open >> ~/.wa-mcp/wa-mcp.log 2>&1 &` or add a cron `@reboot` line |
| QR never appears, state stuck on `connecting`/`closed` | logs; connectivity to `web.whatsapp.com` | Identity fallback (428) is automatic; fix network/proxy; restart the service; retry |
| Log says `connectionReplaced` | `wa-mcp service status`, `ps aux \| grep wa-mcp` | Another instance or machine uses the same session. Stop duplicates; one wa-mcp per account |
| Pairing code request returns an error | number missing country code, or already linked | Use digits with country code; if linked, `wa-mcp logout` first (ask the user) |
| `wa-mcp: command not found` | `WA_MCP_BIN` | Use the full path, or open a new shell so the updated `PATH` loads |
| macOS `killed: 9` | Apple Silicon unsigned binary | `xattr -d com.apple.quarantine <bin>; codesign --force --sign - <bin>`, then restart the LaunchAgent |
| Windows "running scripts is disabled" | execution policy | Use `powershell -ExecutionPolicy Bypass -File ...` |
| Windows SmartScreen on a downloaded exe | | `Unblock-File <exe>` |
| Tools not shown in the client | `claude mcp list` / client logs | Restart client; confirm URL `http://127.0.0.1:7777/mcp` and that `curl /health` works |
| Codex analysis fails when run as a service | `wa-mcp status --json` codex field | Set `codex_path` via `wa_update_settings`; or `codex login` |
| Client gets 401/403 | token required (non-loopback bind) or foreign Host/Origin | Use `wa-mcp config <client>` output; connect via `127.0.0.1` |

Logs: Linux `journalctl --user -u wa-mcp -n 100 --no-pager`; macOS `tail -n 100 ~/.wa-mcp/wa-mcp.log`; Windows `Get-Content $env:USERPROFILE\.wa-mcp\wa-mcp.log -Tail 100` (adjust for `--data-dir`). Logs can contain phone numbers: summarise, do not paste them wholesale.

## Update

```sh
cd ~/.local/share/wa-mcp/src && git pull && ./scripts/install.sh --yes
```
```powershell
cd $env:LOCALAPPDATA\wa-mcp\src; git pull; powershell -ExecutionPolicy Bypass -File scripts\install.ps1 -Yes
```
Data and the WhatsApp link are preserved.

## Uninstall

Only on the user's request.
```sh
./scripts/install.sh --uninstall --yes            # keeps data; stops the server; prefix/data dir come from the saved defaults
./scripts/install.sh --uninstall --purge --yes    # also deletes messages and session (confirm first)
```
```powershell
powershell -ExecutionPolicy Bypass -File scripts\install.ps1 -Uninstall -Yes [-Purge]
```
Also remove the client registration: `claude mcp remove wa-mcp`, or delete the `wa-mcp` entry from the Codex/Cursor/Claude Desktop config.
