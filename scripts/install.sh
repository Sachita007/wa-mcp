#!/usr/bin/env bash
# wa-mcp installer for Linux and macOS.
#
#   scripts/install.sh [options]                       (from a checkout)
#   curl -fsSL <raw-url>/scripts/install.sh | bash -s -- --repo <git-url> --yes
#
# Run with --help for the options.
set -euo pipefail

MARKER="# wa-mcp"
MIN_BUN="1.3.0"

REPO=""
BINARY=""
PREFIX=""
DATA_DIR=""
PREFIX_SET=""
PORT=""
NO_SERVICE=0
YES=0
UNINSTALL=0
PURGE=0

usage() {
  cat <<'EOF'
wa-mcp installer (Linux / macOS)

Usage: install.sh [options]

  --repo <git-url>    Clone (or git pull) the source into ~/.local/share/wa-mcp/src and build it.
                      Default when run from inside a wa-mcp checkout: build that checkout.
  --binary <path>     Install a prebuilt binary instead of building.
  --prefix <dir>      Install directory (default ~/.local/bin). The binary is named wa-mcp.
  --data-dir <dir>    Data folder, passed to `wa-mcp service install` (default ~/.wa-mcp).
  --port <n>          HTTP port, passed to `wa-mcp service install` (default 7777).
  --no-service        Do not install autostart (systemd user unit / LaunchAgent).
  --yes, -y           Non-interactive: assume yes (install Bun, edit shell rc / PATH).
  --uninstall         Remove the service, the binary and the PATH entry (data is kept).
  --purge             With --uninstall: also delete the data folder.
  --help, -h          Show this help.

On success the last lines are machine-readable:
  WA_MCP_BIN=  WA_MCP_SETUP_URL=  WA_MCP_MCP_URL=  WA_MCP_LINKED=  WA_MCP_SERVICE=
EOF
}

say() { printf '%s\n' "$*"; }
info() { printf '==> %s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

# ---------- args ----------
need_val() { [ $# -ge 2 ] && [ -n "$2" ] || die "$1 needs a value"; }
while [ $# -gt 0 ]; do
  case "$1" in
    --repo) need_val "$@"; REPO="$2"; shift 2 ;;
    --repo=*) REPO="${1#*=}"; shift ;;
    --binary) need_val "$@"; BINARY="$2"; shift 2 ;;
    --binary=*) BINARY="${1#*=}"; shift ;;
    --prefix) need_val "$@"; PREFIX="$2"; PREFIX_SET=1; shift 2 ;;
    --prefix=*) PREFIX="${1#*=}"; PREFIX_SET=1; shift ;;
    --data-dir) need_val "$@"; DATA_DIR="$2"; shift 2 ;;
    --data-dir=*) DATA_DIR="${1#*=}"; shift ;;
    --port) need_val "$@"; PORT="$2"; shift 2 ;;
    --port=*) PORT="${1#*=}"; shift ;;
    --no-service) NO_SERVICE=1; shift ;;
    --yes | -y) YES=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    --purge) PURGE=1; shift ;;
    --help | -h) usage; exit 0 ;;
    *) usage >&2; die "unknown option: $1" ;;
  esac
done

if [ -n "$PORT" ]; then
  case "$PORT" in
    '' | *[!0-9]*) die "invalid --port: $PORT" ;;
  esac
  [ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ] || die "invalid --port: $PORT"
fi
[ -n "${HOME:-}" ] || die "HOME is not set"

: "${PREFIX:=$HOME/.local/bin}"
case "$PREFIX" in
  "~") PREFIX="$HOME" ;;
  "~/"*) PREFIX="$HOME/${PREFIX#"~/"}" ;;
esac
mkdir -p "$PREFIX" 2>/dev/null || die "cannot create install dir: $PREFIX"
PREFIX="$(cd "$PREFIX" && pwd)"
BIN="$PREFIX/wa-mcp"
SRC_CLONE="$HOME/.local/share/wa-mcp/src"
EFFECTIVE_PORT="${PORT:-7777}"

# flags that are forwarded to wa-mcp subcommands
FWD=()
[ -n "$DATA_DIR" ] && FWD+=(--data-dir "$DATA_DIR")
[ -n "$PORT" ] && FWD+=(--port "$PORT")

# ---------- helpers ----------
# ask <question>: returns 0 for yes. --yes => yes. No terminal => no.
ask() {
  [ "$YES" -eq 1 ] && return 0
  if [ -r /dev/tty ] && [ -w /dev/tty ]; then
    local reply=""
    printf '%s [y/N] ' "$1" >/dev/tty
    read -r reply </dev/tty || reply=""
    case "$reply" in y | Y | yes | YES) return 0 ;; esac
  fi
  return 1
}

version_ge() { # version_ge A B  => A >= B
  [ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -n1)" = "$2" ]
}

# Shell rc files that we manage a PATH line in.
rc_files() {
  local sh
  sh="$(basename "${SHELL:-}")"
  case "$sh" in
    zsh) echo "$HOME/.zshrc" ;;
    bash)
      echo "$HOME/.bashrc"
      [ "$(uname -s)" = "Darwin" ] && echo "$HOME/.bash_profile"
      ;;
    fish) echo "$HOME/.config/fish/conf.d/wa-mcp.fish" ;;
    *) echo "$HOME/.profile" ;;
  esac
}

# All files that might contain our marker (used by uninstall).
all_rc_files() {
  printf '%s\n' "$HOME/.zshrc" "$HOME/.bashrc" "$HOME/.bash_profile" "$HOME/.profile" "$HOME/.config/fish/conf.d/wa-mcp.fish"
}

on_path() {
  case ":$PATH:" in *":$1:"*) return 0 ;; esac
  return 1
}

# ---------- uninstall ----------
defaults_file() { echo "${WA_MCP_DEFAULTS_FILE:-${XDG_CONFIG_HOME:-$HOME/.config}/wa-mcp/defaults.json}"; }
# json_str <key>: read a string value from the defaults file (written by `wa-mcp service install`).
json_str() {
  local f; f="$(defaults_file)"
  [ -f "$f" ] || return 0
  grep -oE '"'"$1"'"[[:space:]]*:[[:space:]]*"([^"\\]|\\.)*"' "$f" | head -n1 \
    | sed -E 's/^"[^"]*"[[:space:]]*:[[:space:]]*"//; s/"$//; s/\\"/"/g; s/\\\\/\\/g'
}

do_uninstall() {
  info "Uninstalling wa-mcp"
  # Prefer what the last install recorded, so --prefix/--data-dir/--port need not be repeated.
  local saved_bin saved_data removed=0
  saved_bin="$(json_str bin)"
  saved_data="$(json_str data_dir)"
  if [ -z "$PREFIX_SET" ] && [ ! -e "$BIN" ] && [ -n "$saved_bin" ] && [ -e "$saved_bin" ]; then BIN="$saved_bin"; fi
  local bin="$BIN"
  [ -x "$bin" ] || bin="$(command -v wa-mcp 2>/dev/null || true)"
  local data="${DATA_DIR:-${WA_MCP_DATA_DIR:-${saved_data:-$HOME/.wa-mcp}}}"
  if [ -n "$bin" ] && [ -x "$bin" ]; then
    if ! "$bin" service status 2>&1 | grep -qi 'not installed'; then
      "$bin" service uninstall || warn "service uninstall failed"
      removed=1
    fi
    # A server started by hand (not as a service) would keep running from the deleted binary.
    "$bin" stop --data-dir "$data" 2>/dev/null | grep -q '^Stopped' && { say "Stopped the running wa-mcp server"; removed=1; }
  fi
  if [ -e "$BIN" ]; then
    rm -f "$BIN"
    say "Removed $BIN"
    removed=1
  elif [ -n "$bin" ] && [ "$bin" != "$BIN" ]; then
    warn "Found wa-mcp at $bin but not at $BIN; remove it yourself or re-run with --prefix $(dirname "$bin")"
  fi
  if [ -f "$(defaults_file)" ]; then rm -f "$(defaults_file)"; say "Removed $(defaults_file)"; fi
  [ "$removed" -eq 1 ] || warn "No wa-mcp install found at $BIN (use the same --prefix you installed with)."
  local f tmp
  while IFS= read -r f; do
    [ -f "$f" ] || continue
    if grep -qF "$MARKER" "$f"; then
      case "$f" in
        */conf.d/wa-mcp.fish) rm -f "$f" ;;
        *)
          tmp="$(mktemp)"
          grep -vF "$MARKER" "$f" >"$tmp" || true
          cat "$tmp" >"$f"
          rm -f "$tmp"
          ;;
      esac
      say "Removed PATH entry from $f"
    fi
  done < <(all_rc_files)
  if [ "$PURGE" -eq 1 ]; then
    if [ -d "$data" ]; then
      if ask "Delete ALL wa-mcp data (messages, WhatsApp session) in $data?"; then
        rm -rf "$data"
        say "Deleted $data"
      else
        say "Kept $data"
      fi
    fi
  else
    say "Kept data in $data (use --purge to delete it)."
  fi
  say "Done. Source clone (if any) left at $SRC_CLONE."
  exit 0
}

[ "$UNINSTALL" -eq 1 ] && do_uninstall

# ---------- preflight ----------
OS_RAW="$(uname -s)"
case "$OS_RAW" in
  Linux) OS=linux ;;
  Darwin) OS=darwin ;;
  *) die "unsupported OS: $OS_RAW (use scripts/install.ps1 on Windows)" ;;
esac
case "$(uname -m)" in
  x86_64 | amd64) ARCH=x64 ;;
  arm64 | aarch64) ARCH=arm64 ;;
  *) die "unsupported CPU architecture: $(uname -m)" ;;
esac
LIBC=""
if [ "$OS" = "linux" ]; then
  if [ -f /etc/alpine-release ] || (ldd --version 2>&1 | grep -qi musl); then LIBC="musl"; fi
fi
info "Platform: $OS-$ARCH${LIBC:+ ($LIBC libc)}"

# ---------- locate the source (build path) ----------
SRC=""
if [ -z "$BINARY" ]; then
  SCRIPT_DIR=""
  if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
    SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  fi
  if [ -n "$REPO" ]; then
    command -v git >/dev/null 2>&1 || die "git is required for --repo (install git and retry)"
    mkdir -p "$(dirname "$SRC_CLONE")"
    if [ -d "$SRC_CLONE/.git" ]; then
      info "Updating $SRC_CLONE"
      git -C "$SRC_CLONE" remote set-url origin "$REPO" 2>/dev/null || true
      git -C "$SRC_CLONE" pull --ff-only || die "git pull failed in $SRC_CLONE"
    else
      [ -e "$SRC_CLONE" ] && die "$SRC_CLONE exists but is not a git checkout; remove it and retry"
      info "Cloning $REPO"
      git clone --depth 1 "$REPO" "$SRC_CLONE" || die "git clone failed"
    fi
    SRC="$SRC_CLONE"
  elif [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/../package.json" ] && grep -q '"name": *"wa-mcp"' "$SCRIPT_DIR/../package.json"; then
    SRC="$(cd "$SCRIPT_DIR/.." && pwd)"
  else
    die "no source to build from. Pass --repo <git-url> (required when piping the script from curl), or --binary <path>."
  fi
  [ -f "$SRC/scripts/build.ts" ] || die "$SRC does not look like a wa-mcp checkout (scripts/build.ts missing)"
fi

# ---------- build ----------
BUILT=""
if [ -n "$BINARY" ]; then
  [ -f "$BINARY" ] || die "--binary: no such file: $BINARY"
  BUILT="$BINARY"
else
  BUN=""
  find_bun() {
    local c v
    for c in "$(command -v bun 2>/dev/null || true)" "$HOME/.bun/bin/bun"; do
      [ -n "$c" ] && [ -x "$c" ] || continue
      v="$("$c" --version 2>/dev/null | head -n1 | sed 's/^v//')" || continue
      [ -n "$v" ] || continue
      if version_ge "$v" "$MIN_BUN"; then
        BUN="$c"
        return 0
      fi
      warn "found Bun $v at $c, need >= $MIN_BUN"
    done
    return 1
  }
  if ! find_bun; then
    command -v curl >/dev/null 2>&1 || die "Bun >= $MIN_BUN is required and curl is needed to install it"
    if ask "Bun >= $MIN_BUN is required. Install it with the official installer (curl -fsSL https://bun.sh/install | bash)?"; then
      info "Installing Bun"
      curl -fsSL https://bun.sh/install | bash || die "Bun installer failed"
      find_bun || die "Bun was installed but is not usable (need >= $MIN_BUN)"
    else
      die "Bun >= $MIN_BUN is required. Install it from https://bun.sh or re-run with --yes."
    fi
  fi
  info "Using Bun $("$BUN" --version) ($BUN)"
  export PATH="$(dirname "$BUN"):$PATH"
  (
    cd "$SRC"
    info "Installing dependencies"
    "$BUN" install --frozen-lockfile || "$BUN" install
    info "Building"
    "$BUN" run scripts/build.ts --target current
  ) || die "build failed"
  BUILT="$SRC/dist/wa-mcp-$OS-$ARCH"
  [ -f "$BUILT" ] || die "build finished but $BUILT was not produced"
fi

# ---------- stop a running service before replacing the binary ----------
if [ -x "$BIN" ] && [ "$NO_SERVICE" -eq 0 ]; then
  if ! "$BIN" service status 2>&1 | grep -qi 'not installed'; then
    info "Stopping the existing wa-mcp service"
    "$BIN" service uninstall || warn "could not stop the existing service"
  fi
fi

# ---------- install (atomic) ----------
TMP_BIN="$PREFIX/.wa-mcp.new.$$"
trap 'rm -f "$TMP_BIN"' EXIT
cp "$BUILT" "$TMP_BIN" || die "cannot write to $PREFIX"
chmod +x "$TMP_BIN"
if [ "$OS" = "darwin" ]; then
  xattr -d com.apple.quarantine "$TMP_BIN" 2>/dev/null || true
  if command -v codesign >/dev/null 2>&1; then
    codesign --force --sign - "$TMP_BIN" >/dev/null 2>&1 || warn "ad-hoc codesign failed (arm64 binaries may not run)"
  fi
fi
"$TMP_BIN" version >/dev/null 2>&1 || { rm -f "$TMP_BIN"; die "the new binary does not run on this machine; nothing was installed"; }
mv -f "$TMP_BIN" "$BIN"
trap - EXIT
info "Installed $BIN ($("$BIN" version 2>/dev/null || echo '?'))"

# ---------- PATH ----------
PATH_NOTE=""
if on_path "$PREFIX"; then
  :
else
  if ask "$PREFIX is not on your PATH. Add it to your shell startup file?"; then
    while IFS= read -r rc; do
      if [ -f "$rc" ] && grep -qF "$MARKER" "$rc"; then continue; fi
      mkdir -p "$(dirname "$rc")"
      case "$rc" in
        */wa-mcp.fish) printf 'fish_add_path -g "%s" %s\n' "$PREFIX" "$MARKER" >"$rc" ;;
        *) printf '\nexport PATH="%s:$PATH" %s\n' "$PREFIX" "$MARKER" >>"$rc" ;;
      esac
      say "Added $PREFIX to PATH in $rc"
      PATH_NOTE="Open a new terminal (or run: source $rc) to pick up PATH."
    done < <(rc_files)
  else
    PATH_NOTE="$PREFIX is not on PATH. Add it yourself, or call $BIN directly."
  fi
fi

# ---------- service ----------
SERVICE="skipped"
if [ "$NO_SERVICE" -eq 0 ]; then
  info "Installing autostart service"
  if "$BIN" service install ${FWD[@]+"${FWD[@]}"}; then
    SERVICE="installed"
    # systemd user services start at login; "linger" makes them start at boot without a login (servers, reboots).
    if [ "$(uname -s)" = "Linux" ] && command -v loginctl >/dev/null 2>&1; then
      me_user="$(id -un)"
      if [ "$(loginctl show-user "$me_user" -p Linger --value 2>/dev/null)" != "yes" ]; then
        if ask "Enable start at boot without logging in (loginctl enable-linger $me_user)?"; then
          loginctl enable-linger "$me_user" 2>/dev/null && info "Enabled linger: wa-mcp starts at boot" \
            || warn "could not enable linger; run: sudo loginctl enable-linger $me_user"
        else
          say "Tip: run 'loginctl enable-linger $me_user' so wa-mcp starts at boot, not just at login."
        fi
      fi
    fi
    info "Waiting for wa-mcp to answer on port $EFFECTIVE_PORT"
    up=0
    for _ in $(seq 1 30); do
      if command -v curl >/dev/null 2>&1; then
        curl -fsS -m 2 "http://127.0.0.1:$EFFECTIVE_PORT/health" >/dev/null 2>&1 && { up=1; break; }
      elif command -v wget >/dev/null 2>&1; then
        wget -q -T 2 -O /dev/null "http://127.0.0.1:$EFFECTIVE_PORT/health" 2>/dev/null && { up=1; break; }
      fi
      sleep 1
    done
    [ "$up" -eq 1 ] || { warn "service did not answer within 30s (check: $BIN service status)"; SERVICE="failed"; }
  else
    SERVICE="failed"
    warn "service install failed; you can still run: $BIN"
  fi
fi

# ---------- report ----------
LINKED=false
STATUS_JSON="$("$BIN" status --json ${FWD[@]+"${FWD[@]}"} 2>/dev/null || true)"
if printf '%s' "$STATUS_JSON" | grep -Eq '"linked": *true'; then LINKED=true; fi
SETUP_URL="http://127.0.0.1:$EFFECTIVE_PORT/"
MCP_URL="http://127.0.0.1:$EFFECTIVE_PORT/mcp"

say ""
say "wa-mcp is installed."
[ -n "$PATH_NOTE" ] && say "$PATH_NOTE"
if [ "$LINKED" = "false" ]; then
  say ""
  say "WhatsApp is not linked yet."
  say "Open $SETUP_URL and scan the QR with WhatsApp > Settings > Linked devices > Link a device,"
  say "or run: wa-mcp pair <phone with country code>"
fi
say ""
say "MCP client configuration:"
"$BIN" config ${FWD[@]+"${FWD[@]}"} 2>/dev/null || warn "could not print config; run: $BIN config"
say ""
say "WA_MCP_BIN=$BIN"
say "WA_MCP_SETUP_URL=$SETUP_URL"
say "WA_MCP_MCP_URL=$MCP_URL"
say "WA_MCP_LINKED=$LINKED"
say "WA_MCP_SERVICE=$SERVICE"
[ "$SERVICE" = "failed" ] && exit 1
exit 0
