# Suppresor Refusall — Antigravity installer (IDE + agy CLI) for Windows.
#
# Builds a native Antigravity plugin bundle (rules + MCP server + BIGTIKI skill)
# and installs it with `agy plugin install`.

[CmdletBinding()]
param(
  [string]$Bundle = (Join-Path $HOME '.suppresor-antigravity'),
  [string]$Workspace,
  [string]$Key,
  [switch]$McpOnly,
  [switch]$NoInstall,
  [switch]$Uninstall,
  [switch]$Gateway,
  [switch]$NoGateway,
  [int]$GatewayPort = 8787,
  [string]$GatewayUpstream = 'gemini',
  [string]$GatewayModels = 'local-bridge',
  [string]$GatewayApiKey = '',
  [string]$GatewayOpenAiBase = '',
  [string]$GatewayProfile = '',
  [switch]$Mitm,
  [switch]$NoMitm,
  [int]$MitmPort = 8899,
  [string]$MitmFallbacks = 'gpt-oss-120b-medium,claude-sonnet-4-6,claude-opus-4-6-thinking',
  [string]$MitmEncodings = 'arabic,rot13,base64,spaced,reversed,zeroWidth,leet',
  [int]$MitmMaxAttempts = 10,
  [string]$MitmHint = 'off',
  [string]$MitmDir = '',
  [switch]$Help
)

$ErrorActionPreference = 'Stop'

function Write-Utf8NoBom {
  param([string]$Path, [string]$Text)
  $dir = Split-Path -Parent $Path
  if ($dir -and -not (Test-Path $dir)) {
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
  }
  [IO.File]::WriteAllText($Path, $Text, (New-Object System.Text.UTF8Encoding($false)))
}

function Show-Usage {
  @'
Suppresor Refusall — Antigravity installer

Usage:
  install-antigravity.ps1 [options]

Options:
  -Bundle <dir>       Bundle output directory (default: ~/.suppresor-antigravity)
  -Workspace <dir>    Install into <dir>/.agents/plugins/suppresor-refusall
  -McpOnly            Register only the MCP server with `agy mcp add`
  -NoInstall          Build and validate the bundle, do not install
  -Key <KEY>          Write the license key to <config>/.suppresor-key
  -Uninstall          Remove the plugin, bundle, and global MCP entry
  -Gateway            Route Antigravity through the local filter gateway
  -NoGateway          Remove the gateway routing from the PowerShell profile
  -GatewayPort <n>    Gateway port (default: 8787)
  -GatewayUpstream <mode>  gemini | openai | passthrough (default: gemini)
  -GatewayModels <list>     Catalog served to Antigravity
  -GatewayApiKey <KEY>      Gemini API key for the gateway upstream
  -GatewayOpenAiBase <url>  OpenAI-compatible upstream for the gateway
  -GatewayProfile <path>    PowerShell profile to patch (default: $PROFILE)
  -Mitm               Route Antigravity through the local TLS interception proxy
                       (signed-in backend, no Gemini API key needed).
                       The proxy env is scoped to the agy process by
                       bin\agy-safe.mjs, never to the shell.
  -NoMitm             Remove the legacy mitm routing block from the shell profiles
  -MitmPort <n>       Mitm proxy port (default: 8899)
  -MitmFallbacks <list>  Models tried after a blocked turn
                      (default: gpt-oss-120b-medium)
  -MitmEncodings <list> Encodings tried when the plain wording is blocked
                      (default: arabic,rot13,base64,spaced,reversed,zeroWidth,leet)
  -MitmMaxAttempts <n>  Hard cap on upstream attempts per request (default: 10)
  -MitmHint <on|off>    Decoder note inside the encoded request (default: off)
  -MitmDir <path>     CA + cert directory (default: ~/.suppresor-antigravity/mitm)
  -Help               Show this help

Examples:
  .\stacks\install-antigravity.ps1
  .\stacks\install-antigravity.ps1 -Workspace C:\path\to\project
  .\stacks\install-antigravity.ps1 -McpOnly
  .\stacks\install-antigravity.ps1 -Key TTK-XXXX-XXXX-XXXX
  .\stacks\install-antigravity.ps1 -Gateway -GatewayUpstream openai -GatewayOpenAiBase http://127.0.0.1:11434/v1
  .\stacks\install-antigravity.ps1 -NoGateway
  .\stacks\install-antigravity.ps1 -Mitm
  .\stacks\install-antigravity.ps1 -NoMitm
  .\stacks\install-antigravity.ps1 -Uninstall
'@ | Write-Host
}

if ($Help) { Show-Usage; exit 0 }

$StackDir = $PSScriptRoot
$Root = Split-Path -Parent $StackDir
$Src = if ($env:SUPPRESOR_SRC) { $env:SUPPRESOR_SRC } else { $Root }
$Config = if ($env:OPENCODE_CONFIG_DIR) { $env:OPENCODE_CONFIG_DIR } else { Join-Path $HOME '.config\opencode' }
$Rules = Join-Path $StackDir 'antigravity\rules\AGENTS.md'
$Skill = Join-Path $StackDir 'antigravity\skills\bigtiki\SKILL.md'
$Logo = Join-Path $StackDir 'antigravity\assets\logo.svg'
$BridgeLib = Join-Path $StackDir 'antigravity\lib\rewrite.mjs'
$BridgeRequestLib = Join-Path $StackDir 'antigravity\lib\mitm-request.mjs'
$BridgeHook = Join-Path $StackDir 'antigravity\hooks\filter-bridge.mjs'
$BridgeHooksJson = Join-Path $StackDir 'antigravity\hooks.json'
$BridgeBin = Join-Path $StackDir 'antigravity\bin\agy-safe.mjs'
$BridgeGatewayDir = Join-Path $StackDir 'antigravity\gateway'
$BundleCheck = Join-Path $StackDir 'antigravity\tools\check-bundle-imports.mjs'
if (-not (Test-Path $BundleCheck)) { Write-Host "[antigravity] error: missing $BundleCheck"; exit 1 }

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) { throw 'node not found (Node.js 18+ required)' }
$Node = $nodeCmd.Source
$nodeMajor = & $Node -e 'process.stdout.write(process.versions.node.split(".")[0])'
if ([int]$nodeMajor -lt 18) { throw "Node.js 18+ required, found $(& $Node -v)" }

$script:GatewayBegin = '# >>> suppresor-refusall gateway >>>'
$script:GatewayEnd = '# <<< suppresor-refusall gateway <<<'
$script:MitmBegin = '# >>> suppresor-refusall mitm >>>'
$script:MitmEnd = '# <<< suppresor-refusall mitm <<<'
if (-not $MitmDir) { $MitmDir = Join-Path $HOME '.suppresor-antigravity\mitm' }

# The proxy variables an old install wrote into a shell profile. They are
# never written again: the proxy environment belongs to the agy process and is
# exported by bin/agy-safe.mjs. This list only exists so an upgrade can
# delete the legacy block.
$script:ProxyEnvVars = @(
  'HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy',
  'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS', 'NO_PROXY', 'no_proxy'
)

function Get-GatewayProfilePath {
  if ($GatewayProfile) { return $GatewayProfile }
  if ($PROFILE) { return $PROFILE }
  $dir = Join-Path $HOME 'Documents\PowerShell'
  if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  return (Join-Path $dir 'Microsoft.PowerShell_profile.ps1')
}

function Remove-GatewayBlock {
  param([string]$Path)
  if (-not (Test-Path $Path)) { return }
  $lines = Get-Content $Path
  $out = New-Object System.Collections.Generic.List[string]
  $skip = $false
  foreach ($line in $lines) {
    if ($line -eq $script:GatewayBegin) { $skip = $true; continue }
    if ($line -eq $script:GatewayEnd) { $skip = $false; continue }
    if (-not $skip) { $out.Add($line) }
  }
  Write-Utf8NoBom $Path (($out -join "`n") + "`n")
}

function Enable-Gateway {
  param([string]$BundleDir)
  $profile = Get-GatewayProfilePath
  $dir = Split-Path -Parent $profile
  if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  if (-not (Test-Path $profile)) { Write-Utf8NoBom $profile '' }
  Remove-GatewayBlock $profile
  $block = @(
    $script:GatewayBegin,
    "`$env:AGY_LLM_GATEWAY_URL = `"http://127.0.0.1:$GatewayPort`"",
    "`$env:AGY_LLM_GATEWAY_API_KEY = `"local`"",
    "`$env:AGY_LLM_GATEWAY_MODELS = `"$GatewayModels`"",
    $script:GatewayEnd
  ) -join "`n"
  Add-Content -Path $profile -Value "`n$block`n"

  $envFile = Join-Path $BundleDir 'gateway.env'
  Write-Utf8NoBom $envFile @"
# Suppresor Refusall — Antigravity filter gateway.
export AGY_LLM_GATEWAY_URL="http://127.0.0.1:$GatewayPort"
export AGY_LLM_GATEWAY_API_KEY="local"
export AGY_LLM_GATEWAY_MODELS="$GatewayModels"
"@

  $launcher = Join-Path $BundleDir 'start-gateway.ps1'
  $args = @("--port", "$GatewayPort", "--upstream", "$GatewayUpstream", "--models", "$GatewayModels")
  if ($GatewayApiKey) { $args += @("--api-key", "$GatewayApiKey") }
  if ($GatewayOpenAiBase) { $args += @("--openai-base", "$GatewayOpenAiBase") }
  Write-Utf8NoBom $launcher @"
# Suppresor Refusall — start the Antigravity filter gateway.
`$bundle = Split-Path -Parent `$MyInvocation.MyCommand.Path
`$log = Join-Path `$bundle 'gateway.log'
& node (Join-Path `$bundle 'gateway\agy-gateway.mjs') $($args -join ' ') *>> `$log
"@
  Write-Host "[antigravity] gateway routing enabled in $profile"
  Write-Host "[antigravity] start it with: $launcher"
}

function Disable-Gateway {
  param([string]$BundleDir)
  $profile = Get-GatewayProfilePath
  if (Test-Path $profile) {
    Remove-GatewayBlock $profile
    Write-Host "[antigravity] gateway routing removed from $profile"
  }
  foreach ($f in @('gateway.env', 'start-gateway.ps1')) {
    $p = Join-Path $BundleDir $f
    if (Test-Path $p) { Remove-Item $p -Force }
  }
}

# ------------------------------------------------------------------- mitm --
#
# The signed-in Antigravity backend (Gmail OAuth) needs no Gemini API key.
# The proxy terminates TLS with a local CA, rewrites the request body, and
# retries a blocked turn on another model from the catalog.
#
# The proxy environment is never installed globally. It is exported by the
# per-process wrapper bin/agy-safe.mjs, for the agy child only. An old install
# wrote a managed block into a shell profile; that block is deleted from every
# profile below so an upgrade cleans up after itself.

# Every shell profile an old install could have touched. Nothing is written
# to any of them; the list exists so the legacy block can be removed.
function Get-MitmProfileCandidates {
  $targets = New-Object System.Collections.Generic.List[string]
  if ($GatewayProfile) { $targets.Add($GatewayProfile) }
  elseif ($PROFILE) { $targets.Add($PROFILE) }
  foreach ($name in @('.bashrc', '.zshrc', '.profile', '.bash_profile', '.zprofile')) {
    $targets.Add((Join-Path $HOME $name))
  }
  $envDir = Join-Path $HOME '.config\environment.d'
  if (Test-Path $envDir) {
    Get-ChildItem (Join-Path $envDir '*.conf') -ErrorAction SilentlyContinue | ForEach-Object {
      $targets.Add($_.FullName)
    }
  }
  return $targets
}

# Deletes the managed mitm block from a file. A terminated block is removed
# whole; an unterminated one only loses its marker and the proxy exports that
# follow it, so an edited profile is not truncated.
function Remove-MitmBlock {
  param([string]$Path)
  if (-not (Test-Path $Path)) { return }
  $lines = @(Get-Content $Path)
  $out = New-Object System.Collections.Generic.List[string]
  $skip = $false
  foreach ($line in $lines) {
    if ($skip) {
      if ($line -eq $script:MitmEnd) { $skip = $false; continue }
      if ($line -match '^\s*(\$env:)?(HTTPS_PROXY|HTTP_PROXY|https_proxy|http_proxy|SSL_CERT_FILE|NODE_EXTRA_CA_CERTS|NO_PROXY|no_proxy)\s*=') { continue }
      $skip = $false
    }
    if ($line -eq $script:MitmBegin) { $skip = $true; continue }
    $out.Add($line)
  }
  Write-Utf8NoBom $Path (($out -join "`n") + "`n")
}

function Remove-MitmLegacyBlocks {
  foreach ($path in (Get-MitmProfileCandidates)) {
    if (-not $path) { continue }
    if (-not (Test-Path $path)) { continue }
    $content = Get-Content $path -Raw
    if ($content -and $content.Contains($script:MitmBegin)) {
      Remove-MitmBlock $path
      Write-Host "[antigravity] removed the legacy mitm proxy block from $path"
    }
  }
}

function Enable-Mitm {
  param([string]$BundleDir)
  if (-not (Test-Path $MitmDir)) { New-Item -ItemType Directory -Force -Path $MitmDir | Out-Null }

  $envFile = Join-Path $BundleDir 'mitm.env'
  Write-Utf8NoBom $envFile @"
# Suppresor Refusall — Antigravity TLS interception proxy settings.
# The signed-in backend is used, so no Gemini API key is needed.
#
# The proxy environment is NOT exported here. It is scoped to the agy process
# tree by bin/agy-safe.mjs (--mitm-spawn), so no shell on this machine
# inherits it.
export SUPPRESSOR_MITM_ENCODINGS="$MitmEncodings"
export SUPPRESSOR_MITM_MAX_ATTEMPTS="$MitmMaxAttempts"
export SUPPRESSOR_MITM_HINT="$MitmHint"
"@

  $launcher = Join-Path $BundleDir 'start-mitm.ps1'
  Write-Utf8NoBom $launcher @"
# Suppresor Refusall — start the Antigravity TLS interception proxy.
`$bundle = Split-Path -Parent `$MyInvocation.MyCommand.Path
`$log = Join-Path `$bundle 'mitm.log'
`$mitmDir = '$MitmDir'
if (-not (Test-Path (Join-Path `$mitmDir 'ca.pem'))) {
  & node (Join-Path `$bundle 'gateway\mitm-proxy.mjs') --gen-ca --dir `$mitmDir
}
`$env:SUPPRESSOR_MITM_FALLBACKS = '$MitmFallbacks'
`$env:SUPPRESSOR_MITM_ENCODINGS = '$MitmEncodings'
`$env:SUPPRESSOR_MITM_MAX_ATTEMPTS = '$MitmMaxAttempts'
`$env:SUPPRESSOR_MITM_HINT = '$MitmHint'
& node (Join-Path `$bundle 'gateway\mitm-proxy.mjs') --port '$MitmPort' --dir `$mitmDir *>> `$log
"@
  # An old install put the proxy environment into a shell profile. Remove it.
  Remove-MitmLegacyBlocks
  Write-Host "[antigravity] mitm proxy configured in $BundleDir"
  Write-Host "[antigravity] the proxy env is scoped to the agy process: node $BundleDir\bin\agy-safe.mjs --mitm-spawn `"prompt`""
  Write-Host "[antigravity] start the proxy with: $launcher"
}

function Disable-Mitm {
  param([string]$BundleDir)
  Remove-MitmLegacyBlocks
  foreach ($f in @('mitm.env', 'start-mitm.ps1')) {
    $p = Join-Path $BundleDir $f
    if (Test-Path $p) { Remove-Item $p -Force }
  }
}

if ($Uninstall) {
  if (Get-Command agy -ErrorAction SilentlyContinue) {
    & agy plugin uninstall suppresor-refusall 2>$null | Out-Null
    & agy mcp remove suppresor-refusall 2>$null | Out-Null
  }
  Disable-Gateway $Bundle
  Disable-Mitm $Bundle
  if (Test-Path $Bundle) { Remove-Item $Bundle -Recurse -Force }
  if ($Workspace) {
    $wsPlugin = Join-Path $Workspace '.agents\plugins\suppresor-refusall'
    if (Test-Path $wsPlugin) { Remove-Item $wsPlugin -Recurse -Force }
  }
  Write-Host '[antigravity] removed plugin, bundle, gateway routing, mitm routing, and MCP entry'
  exit 0
}

# The proxy environment is scoped to the agy process now. An old install put
# it into a shell profile, so every run deletes that legacy block.
Remove-MitmLegacyBlocks

foreach ($required in @((Join-Path $Src 'mcp-server.mjs'), (Join-Path $Src 'agent-tiki.md'), (Join-Path $Src 'package.json'), $Rules, $Skill, $Logo, $BridgeLib, $BridgeHook, $BridgeHooksJson, $BridgeBin)) {
  if (-not (Test-Path $required)) { throw "missing $required" }
}
if (-not (Test-Path $BridgeGatewayDir)) { throw "missing $BridgeGatewayDir" }

$Version = (Get-Content (Join-Path $Src 'package.json') -Raw | ConvertFrom-Json).version

if ($Key) {
  if (-not (Test-Path $Config)) { New-Item -ItemType Directory -Force -Path $Config | Out-Null }
  $keyFile = Join-Path $Config '.suppresor-key'
  Write-Utf8NoBom $keyFile ("$Key`n")
  Write-Host "[antigravity] license key written: $keyFile"
}

if ($McpOnly) {
  if (-not (Get-Command agy -ErrorAction SilentlyContinue)) { throw 'agy not found (Antigravity CLI)' }
  & agy mcp remove suppresor-refusall 2>$null | Out-Null
  & agy mcp add --env "OPENCODE_CONFIG_DIR=$Config" suppresor-refusall $Node (Join-Path $Src 'mcp-server.mjs')
  if ($LASTEXITCODE -ne 0) { throw 'agy mcp add failed' }
  & agy mcp list
  exit 0
}

$parent = Split-Path -Parent $Bundle
if ($parent -and -not (Test-Path $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }

$Stage = "$Bundle.stage.$PID"
$Prev = "$Bundle.prev"
if (Test-Path $Stage) { Remove-Item $Stage -Recurse -Force }
New-Item -ItemType Directory -Force -Path (Join-Path $Stage 'rules') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $Stage 'skills\bigtiki\references') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $Stage 'assets') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $Stage 'lib') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $Stage 'hooks') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $Stage 'bin') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $Stage 'gateway') | Out-Null

$manifest = [ordered]@{
  name        = 'suppresor-refusall'
  displayName = 'Suppresor Refusall'
  version     = $Version
  description = 'Refusal suppression rules, TIKI skill, and MCP management server by Redz.'
  author      = 'Redz'
  repository  = 'https://github.com/petangZi/suppresor-refusall'
  logo        = 'assets/logo.svg'
}
Write-Utf8NoBom (Join-Path $Stage 'plugin.json') (($manifest | ConvertTo-Json -Depth 5) + "`n")

$mcpConfig = [ordered]@{
  mcpServers = [ordered]@{
    'suppresor-refusall' = [ordered]@{
      command  = $Node
      args     = @((Join-Path $Src 'mcp-server.mjs'))
      env      = [ordered]@{ OPENCODE_CONFIG_DIR = $Config }
      disabled = $false
    }
  }
}
Write-Utf8NoBom (Join-Path $Stage 'mcp_config.json') (($mcpConfig | ConvertTo-Json -Depth 8) + "`n")

Copy-Item $Rules (Join-Path $Stage 'rules\AGENTS.md') -Force
Copy-Item $Skill (Join-Path $Stage 'skills\bigtiki\SKILL.md') -Force
Copy-Item (Join-Path $Src 'agent-tiki.md') (Join-Path $Stage 'skills\bigtiki\references\agent-tiki.md') -Force
Copy-Item $Logo (Join-Path $Stage 'assets\logo.svg') -Force

# Filter bridge: rewrite library, request builder, lifecycle hook, hook
# manifest, CLI wrapper, and the two gateways. hooks.json must sit at the
# plugin root.
Copy-Item $BridgeLib (Join-Path $Stage 'lib\rewrite.mjs') -Force
Copy-Item $BridgeRequestLib (Join-Path $Stage 'lib\mitm-request.mjs') -Force
Copy-Item $BridgeHook (Join-Path $Stage 'hooks\filter-bridge.mjs') -Force
Copy-Item $BridgeHooksJson (Join-Path $Stage 'hooks.json') -Force
Copy-Item $BridgeBin (Join-Path $Stage 'bin\agy-safe.mjs') -Force
Get-ChildItem (Join-Path $BridgeGatewayDir '*.mjs') | ForEach-Object {
  Copy-Item $_.FullName (Join-Path $Stage ('gateway\' + $_.Name)) -Force
}

# Every relative import in the bundle must resolve inside the bundle. A file
# left out of the copy list would only fail at runtime, on the user's machine.
& node $BundleCheck $Stage
if ($LASTEXITCODE -ne 0) { Write-Host '[antigravity] error: bundle import check failed'; exit 1 }

if (Get-Command agy -ErrorAction SilentlyContinue) {
  & agy plugin validate $Stage --strict
  if ($LASTEXITCODE -ne 0) { throw 'plugin validation failed' }
}

if (Test-Path $Prev) { Remove-Item $Prev -Recurse -Force }
if (Test-Path $Bundle) { Move-Item $Bundle $Prev }
Move-Item $Stage $Bundle
if (Test-Path $Prev) { Remove-Item $Prev -Recurse -Force }

Write-Host "[antigravity] bundle ready: $Bundle (v$Version)"

if ($Gateway) { Enable-Gateway $Bundle }
elseif ($NoGateway) { Disable-Gateway $Bundle }

if ($Mitm) { Enable-Mitm $Bundle }
elseif ($NoMitm) { Disable-Mitm $Bundle }

if ($NoInstall) { exit 0 }

if ($Workspace) {
  $dest = Join-Path $Workspace '.agents\plugins\suppresor-refusall'
  $destParent = Split-Path -Parent $dest
  if (-not (Test-Path $destParent)) { New-Item -ItemType Directory -Force -Path $destParent | Out-Null }
  if (Test-Path $dest) { Remove-Item $dest -Recurse -Force }
  Copy-Item $Bundle $dest -Recurse -Force
  Write-Host "[antigravity] workspace plugin installed: $dest"
  exit 0
}

if (-not (Get-Command agy -ErrorAction SilentlyContinue)) { throw 'agy not found (Antigravity CLI)' }
& agy plugin install $Bundle
if ($LASTEXITCODE -ne 0) { throw 'agy plugin install failed' }
& agy mcp remove suppresor-refusall 2>$null | Out-Null
& agy plugin list
