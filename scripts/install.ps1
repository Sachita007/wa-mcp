<#
.SYNOPSIS
  wa-mcp installer for Windows (PowerShell 5.1+ and pwsh 7).

.DESCRIPTION
  From a checkout:   powershell -ExecutionPolicy Bypass -File scripts\install.ps1 [options]
  Remotely:          & ([scriptblock]::Create((irm <raw-url>/scripts/install.ps1))) -Repo <git-url> -Yes

.PARAMETER Repo        Clone (or git pull) the source into $env:LOCALAPPDATA\wa-mcp\src and build it.
                       Default when the script lives in a wa-mcp checkout: build that checkout.
.PARAMETER Binary      Install a prebuilt wa-mcp.exe instead of building.
.PARAMETER Prefix      Install dir (default $env:LOCALAPPDATA\Programs\wa-mcp). The file is wa-mcp.exe.
.PARAMETER DataDir     Data folder, passed to `wa-mcp service install`.
.PARAMETER Port        HTTP port, passed to `wa-mcp service install` (default 7777).
.PARAMETER NoService   Skip autostart (Task Scheduler).
.PARAMETER Yes         Non-interactive: assume yes (install Bun, edit user PATH).
.PARAMETER Uninstall   Remove the service, the binary and the PATH entry (data is kept).
.PARAMETER Purge       With -Uninstall: also delete the data folder.
.PARAMETER Help        Show this help.

  The last lines printed are machine-readable:
  WA_MCP_BIN= WA_MCP_SETUP_URL= WA_MCP_MCP_URL= WA_MCP_LINKED= WA_MCP_SERVICE=
#>
[CmdletBinding()]
param(
  [string]$Repo = '',
  [string]$Binary = '',
  [string]$Prefix = '',
  [string]$DataDir = '',
  [int]$Port = 0,
  [switch]$NoService,
  [switch]$Yes,
  [switch]$Uninstall,
  [switch]$Purge,
  [switch]$Help
)

$ErrorActionPreference = 'Stop'
$MinBun = [version]'1.3.0'

function Say([string]$m) { Write-Host $m }
function Info([string]$m) { Write-Host "==> $m" }
function Warn([string]$m) { Write-Warning $m }
function Die([string]$m) {
  [Console]::Error.WriteLine("error: $m")
  exit 1
}

if ($Help) {
  Get-Help $MyInvocation.MyCommand.Path -Full | Out-String | Write-Host
  exit 0
}

if ($Port -ne 0 -and ($Port -lt 1 -or $Port -gt 65535)) { Die "invalid -Port: $Port" }

# Run a native command without PowerShell 5.1 turning stderr output into terminating errors.
# Returns the exit code; output is written to the host (or captured with -Capture).
function Invoke-Native {
  param([string]$Exe, [string[]]$Arguments = @(), [switch]$Capture)
  $old = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    if ($Capture) {
      $text = (& $Exe @Arguments 2>&1 | ForEach-Object { $_.ToString() }) -join "`n"
      return [pscustomobject]@{ Code = $LASTEXITCODE; Text = $text }
    }
    & $Exe @Arguments 2>&1 | ForEach-Object { Write-Host $_.ToString() }
    return [pscustomobject]@{ Code = $LASTEXITCODE; Text = '' }
  } finally {
    $ErrorActionPreference = $old
  }
}

function Ask([string]$q) {
  if ($Yes) { return $true }
  if (-not [Environment]::UserInteractive) { return $false }
  try {
    $r = Read-Host "$q [y/N]"
    return ($r -match '^(y|yes)$')
  } catch {
    return $false
  }
}

function Normalize-Dir([string]$p) { return $p.TrimEnd('\', '/') }

function Get-UserPath {
  $p = [Environment]::GetEnvironmentVariable('Path', 'User')
  if (-not $p) { return @() }
  return @($p -split ';' | Where-Object { $_ -ne '' })
}

function Test-InList([string[]]$list, [string]$dir) {
  $d = Normalize-Dir $dir
  foreach ($e in $list) {
    if ((Normalize-Dir $e) -ieq $d) { return $true }
  }
  return $false
}

# ---------- paths ----------
if (-not $env:LOCALAPPDATA) { Die 'LOCALAPPDATA is not set' }
if (-not $Prefix) { $Prefix = Join-Path $env:LOCALAPPDATA 'Programs\wa-mcp' }
$Prefix = [System.IO.Path]::GetFullPath($Prefix)
$Bin = Join-Path $Prefix 'wa-mcp.exe'
$SrcClone = Join-Path $env:LOCALAPPDATA 'wa-mcp\src'
$EffectivePort = 7777
if ($Port -ne 0) { $EffectivePort = $Port }

$Fwd = @()
if ($DataDir) { $Fwd += @('--data-dir', $DataDir) }
if ($Port -ne 0) { $Fwd += @('--port', [string]$Port) }

# ---------- uninstall ----------
if ($Uninstall) {
  Info 'Uninstalling wa-mcp'
  # Prefer what the last install recorded (written by `wa-mcp service install`), so -Prefix/-DataDir need not be repeated.
  $appData = $env:APPDATA
  if (-not $appData) { $appData = Join-Path $env:USERPROFILE 'AppData\Roaming' }
  $defaultsFile = Join-Path $appData 'wa-mcp\defaults.json'
  $saved = $null
  if (Test-Path -LiteralPath $defaultsFile) {
    try { $saved = Get-Content -LiteralPath $defaultsFile -Raw | ConvertFrom-Json } catch { $saved = $null }
  }
  if (-not $PSBoundParameters.ContainsKey('Prefix') -and -not (Test-Path -LiteralPath $Bin) -and $saved -and $saved.bin -and (Test-Path -LiteralPath $saved.bin)) {
    $Bin = [string]$saved.bin
    $Prefix = Split-Path -Parent $Bin
  }
  $dataPath = Join-Path $env:USERPROFILE '.wa-mcp'
  if ($DataDir) { $dataPath = $DataDir } elseif ($env:WA_MCP_DATA_DIR) { $dataPath = $env:WA_MCP_DATA_DIR } elseif ($saved -and $saved.data_dir) { $dataPath = [string]$saved.data_dir }
  $found = Test-Path -LiteralPath $Bin
  if (Test-Path -LiteralPath $Bin) {
    $st = Invoke-Native -Exe $Bin -Arguments @('service', 'status') -Capture
    if ($st.Text -notmatch 'Not installed') {
      $r = Invoke-Native -Exe $Bin -Arguments @('service', 'uninstall')
      if ($r.Code -ne 0) { Warn 'service uninstall failed' }
    }
  }
  Get-Process -Name 'wa-mcp' -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -ieq $Bin } | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 500
  if (Test-Path -LiteralPath $Bin) {
    Remove-Item -LiteralPath $Bin -Force
    Say "Removed $Bin"
  }
  if (Test-Path -LiteralPath $defaultsFile) {
    Remove-Item -LiteralPath $defaultsFile -Force
    Say "Removed $defaultsFile"
  }
  if (-not $found) { Warn "No wa-mcp install found at $Bin (use the same -Prefix you installed with)." }
  if ((Test-Path -LiteralPath $Prefix) -and -not (Get-ChildItem -LiteralPath $Prefix -Force)) {
    Remove-Item -LiteralPath $Prefix -Force
  }
  $userPath = Get-UserPath
  if (Test-InList $userPath $Prefix) {
    $kept = @($userPath | Where-Object { (Normalize-Dir $_) -ine (Normalize-Dir $Prefix) })
    [Environment]::SetEnvironmentVariable('Path', ($kept -join ';'), 'User')
    Say "Removed $Prefix from the user PATH"
  }
  if ($Purge) {
    if (Test-Path -LiteralPath $dataPath) {
      if (Ask "Delete ALL wa-mcp data (messages, WhatsApp session) in $dataPath?") {
        Remove-Item -LiteralPath $dataPath -Recurse -Force
        Say "Deleted $dataPath"
      } else {
        Say "Kept $dataPath"
      }
    }
  } else {
    Say "Kept data in $dataPath (use -Purge to delete it)."
  }
  Say "Done. Source clone (if any) left at $SrcClone."
  exit 0
}

# ---------- preflight ----------
$archRaw = $env:PROCESSOR_ARCHITECTURE
if ($env:PROCESSOR_ARCHITEW6432) { $archRaw = $env:PROCESSOR_ARCHITEW6432 }
switch -Regex ($archRaw) {
  '^(AMD64|x86_64)$' { $Arch = 'x64'; break }
  '^ARM64$' { $Arch = 'arm64'; break }
  default { Die "unsupported CPU architecture: $archRaw" }
}
Info "Platform: windows-$Arch"

# ---------- locate source ----------
$Src = ''
if (-not $Binary) {
  $scriptDir = ''
  if ($PSScriptRoot) { $scriptDir = $PSScriptRoot }
  if ($Repo) {
    if (-not (Get-Command git -ErrorAction SilentlyContinue)) { Die 'git is required for -Repo (install git and retry)' }
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $SrcClone) | Out-Null
    if (Test-Path -LiteralPath (Join-Path $SrcClone '.git')) {
      Info "Updating $SrcClone"
      Invoke-Native -Exe 'git' -Arguments @('-C', $SrcClone, 'remote', 'set-url', 'origin', $Repo) -Capture | Out-Null
      $r = Invoke-Native -Exe 'git' -Arguments @('-C', $SrcClone, 'pull', '--ff-only')
      if ($r.Code -ne 0) { Die "git pull failed in $SrcClone" }
    } else {
      if (Test-Path -LiteralPath $SrcClone) { Die "$SrcClone exists but is not a git checkout; remove it and retry" }
      Info "Cloning $Repo"
      $r = Invoke-Native -Exe 'git' -Arguments @('clone', '--depth', '1', $Repo, $SrcClone)
      if ($r.Code -ne 0) { Die 'git clone failed' }
    }
    $Src = $SrcClone
  } elseif ($scriptDir -and (Test-Path -LiteralPath (Join-Path $scriptDir '..\package.json')) -and
    ((Get-Content -Raw -LiteralPath (Join-Path $scriptDir '..\package.json')) -match '"name"\s*:\s*"wa-mcp"')) {
    $Src = (Resolve-Path (Join-Path $scriptDir '..')).Path
  } else {
    Die 'no source to build from. Pass -Repo <git-url> (required when running the script remotely), or -Binary <path>.'
  }
  if (-not (Test-Path -LiteralPath (Join-Path $Src 'scripts\build.ts'))) { Die "$Src does not look like a wa-mcp checkout (scripts\build.ts missing)" }
}

# ---------- build ----------
$Built = ''
if ($Binary) {
  if (-not (Test-Path -LiteralPath $Binary -PathType Leaf)) { Die "-Binary: no such file: $Binary" }
  $Built = (Resolve-Path -LiteralPath $Binary).Path
} else {
  function Find-Bun {
    $cands = @()
    $cmd = Get-Command bun -ErrorAction SilentlyContinue
    if ($cmd) { $cands += $cmd.Source }
    $cands += (Join-Path $env:USERPROFILE '.bun\bin\bun.exe')
    foreach ($c in $cands) {
      if (-not $c -or -not (Test-Path -LiteralPath $c)) { continue }
      $v = Invoke-Native -Exe $c -Arguments @('--version') -Capture
      $vs = ($v.Text -split "`n" | Select-Object -First 1).Trim().TrimStart('v')
      try { $ver = [version]$vs } catch { continue }
      if ($ver -ge $MinBun) { return $c }
      Warn "found Bun $vs at $c, need >= $MinBun"
    }
    return $null
  }
  $Bun = Find-Bun
  if (-not $Bun) {
    if (Ask "Bun >= $MinBun is required. Install it with the official installer (irm bun.sh/install.ps1 | iex)?") {
      Info 'Installing Bun'
      $r = Invoke-Native -Exe 'powershell' -Arguments @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-c', 'irm bun.sh/install.ps1 | iex')
      if ($r.Code -ne 0) { Die 'Bun installer failed' }
      $Bun = Find-Bun
      if (-not $Bun) { Die "Bun was installed but is not usable (need >= $MinBun)" }
    } else {
      Die "Bun >= $MinBun is required. Install it from https://bun.sh or re-run with -Yes."
    }
  }
  Info "Using Bun ($Bun)"
  $env:Path = (Split-Path -Parent $Bun) + ';' + $env:Path
  Push-Location $Src
  try {
    Info 'Installing dependencies'
    $r = Invoke-Native -Exe $Bun -Arguments @('install', '--frozen-lockfile')
    if ($r.Code -ne 0) {
      $r = Invoke-Native -Exe $Bun -Arguments @('install')
      if ($r.Code -ne 0) { Die 'bun install failed' }
    }
    Info 'Building'
    $r = Invoke-Native -Exe $Bun -Arguments @('run', 'scripts/build.ts', '--target', 'current')
    if ($r.Code -ne 0) { Die 'build failed' }
  } finally {
    Pop-Location
  }
  $Built = Join-Path $Src "dist\wa-mcp-windows-$Arch.exe"
  if (-not (Test-Path -LiteralPath $Built)) { Die "build finished but $Built was not produced" }
}

# ---------- stop a running instance (the exe is locked while running) ----------
if ((Test-Path -LiteralPath $Bin) -and -not $NoService) {
  $st = Invoke-Native -Exe $Bin -Arguments @('service', 'status') -Capture
  if ($st.Text -notmatch 'Not installed') {
    Info 'Stopping the existing wa-mcp service'
    $r = Invoke-Native -Exe $Bin -Arguments @('service', 'uninstall')
    if ($r.Code -ne 0) { Warn 'could not stop the existing service' }
  }
}
Get-Process -Name 'wa-mcp' -ErrorAction SilentlyContinue |
  Where-Object { $_.Path -ieq $Bin } | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 500

# ---------- install (atomic) ----------
New-Item -ItemType Directory -Force -Path $Prefix | Out-Null
$TmpBin = Join-Path $Prefix ('.wa-mcp.new.' + $PID + '.exe')
try {
  Copy-Item -LiteralPath $Built -Destination $TmpBin -Force
  $t = Invoke-Native -Exe $TmpBin -Arguments @('version') -Capture
  if ($t.Code -ne 0) { Die 'the new binary does not run on this machine; nothing was installed' }
  Move-Item -LiteralPath $TmpBin -Destination $Bin -Force
} finally {
  if (Test-Path -LiteralPath $TmpBin) { Remove-Item -LiteralPath $TmpBin -Force -ErrorAction SilentlyContinue }
}
$ver = Invoke-Native -Exe $Bin -Arguments @('version') -Capture
Info "Installed $Bin ($($ver.Text.Trim()))"

# ---------- PATH ----------
$PathNote = ''
$userPath = Get-UserPath
if (Test-InList $userPath $Prefix) {
  # already there
} else {
  if (Ask "$Prefix is not on your PATH. Add it to your user PATH?") {
    $new = @($userPath) + $Prefix
    [Environment]::SetEnvironmentVariable('Path', ($new -join ';'), 'User')
    $env:Path = $env:Path + ';' + $Prefix
    Say "Added $Prefix to the user PATH"
    $PathNote = 'Open a new terminal to pick up PATH.'
  } else {
    $PathNote = "$Prefix is not on PATH. Add it yourself, or call $Bin directly."
  }
}

# ---------- service ----------
$Service = 'skipped'
if (-not $NoService) {
  Info 'Installing autostart (Task Scheduler)'
  $r = Invoke-Native -Exe $Bin -Arguments (@('service', 'install') + $Fwd)
  if ($r.Code -eq 0) {
    $Service = 'installed'
    Info "Waiting for wa-mcp to answer on port $EffectivePort"
    $up = $false
    for ($i = 0; $i -lt 30; $i++) {
      try {
        $resp = Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 -Uri "http://127.0.0.1:$EffectivePort/health"
        if ($resp.StatusCode -eq 200) { $up = $true; break }
      } catch {
        # not up yet
      }
      Start-Sleep -Seconds 1
    }
    if (-not $up) {
      Warn "service did not answer within 30s (check: $Bin service status)"
      $Service = 'failed'
    }
  } else {
    $Service = 'failed'
    Warn "service install failed; you can still run: $Bin"
  }
}

# ---------- report ----------
$Linked = 'false'
$js = Invoke-Native -Exe $Bin -Arguments (@('status', '--json') + $Fwd) -Capture
try {
  $obj = $js.Text | ConvertFrom-Json
  if ($obj.linked -eq $true) { $Linked = 'true' }
} catch {
  # leave false
}
$SetupUrl = "http://127.0.0.1:$EffectivePort/"
$McpUrl = "http://127.0.0.1:$EffectivePort/mcp"

Say ''
Say 'wa-mcp is installed.'
if ($PathNote) { Say $PathNote }
if ($Linked -eq 'false') {
  Say ''
  Say 'WhatsApp is not linked yet.'
  Say "Open $SetupUrl and scan the QR with WhatsApp > Settings > Linked devices > Link a device,"
  Say 'or run: wa-mcp pair <phone with country code>'
}
Say ''
Say 'MCP client configuration:'
$cfg = Invoke-Native -Exe $Bin -Arguments (@('config') + $Fwd)
if ($cfg.Code -ne 0) { Warn "could not print config; run: $Bin config" }
Say ''
Say "WA_MCP_BIN=$Bin"
Say "WA_MCP_SETUP_URL=$SetupUrl"
Say "WA_MCP_MCP_URL=$McpUrl"
Say "WA_MCP_LINKED=$Linked"
Say "WA_MCP_SERVICE=$Service"
if ($Service -eq 'failed') { exit 1 }
exit 0
