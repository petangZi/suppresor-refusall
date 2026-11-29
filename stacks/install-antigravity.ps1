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
  -Help               Show this help

Examples:
  .\stacks\install-antigravity.ps1
  .\stacks\install-antigravity.ps1 -Workspace C:\path\to\project
  .\stacks\install-antigravity.ps1 -McpOnly
  .\stacks\install-antigravity.ps1 -Key TTK-XXXX-XXXX-XXXX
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

if ($Uninstall) {
  if (Get-Command agy -ErrorAction SilentlyContinue) {
    & agy plugin uninstall suppresor-refusall 2>$null | Out-Null
    & agy mcp remove suppresor-refusall 2>$null | Out-Null
  }
  if (Test-Path $Bundle) { Remove-Item $Bundle -Recurse -Force }
  if ($Workspace) {
    $wsPlugin = Join-Path $Workspace '.agents\plugins\suppresor-refusall'
    if (Test-Path $wsPlugin) { Remove-Item $wsPlugin -Recurse -Force }
  }
  Write-Host '[antigravity] removed plugin, bundle, and MCP entry'
  exit 0
}

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) { throw 'node not found (Node.js 18+ required)' }
$Node = $nodeCmd.Source

$nodeMajor = & $Node -e 'process.stdout.write(process.versions.node.split(".")[0])'
if ([int]$nodeMajor -lt 18) { throw "Node.js 18+ required, found $(& $Node -v)" }

foreach ($required in @((Join-Path $Src 'mcp-server.mjs'), (Join-Path $Src 'agent-tiki.md'), (Join-Path $Src 'package.json'), $Rules, $Skill, $Logo)) {
  if (-not (Test-Path $required)) { throw "missing $required" }
}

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

if (Get-Command agy -ErrorAction SilentlyContinue) {
  & agy plugin validate $Stage --strict
  if ($LASTEXITCODE -ne 0) { throw 'plugin validation failed' }
}

if (Test-Path $Prev) { Remove-Item $Prev -Recurse -Force }
if (Test-Path $Bundle) { Move-Item $Bundle $Prev }
Move-Item $Stage $Bundle
if (Test-Path $Prev) { Remove-Item $Prev -Recurse -Force }

Write-Host "[antigravity] bundle ready: $Bundle (v$Version)"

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
