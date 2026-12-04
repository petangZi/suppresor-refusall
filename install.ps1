param(
  [string]$Key = $env:SUPPRESOR_LICENSE_KEY,
  [string]$ConfigDir = $env:OPENCODE_CONFIG_DIR,
  [switch]$Local,
  [string]$Mode = "auto",
  [switch]$NoVerify,
  [string]$Repo = "petangZi/suppresor-refusall",
  [string]$Branch = "main",
  [string]$Version = $(if ($env:SUPPRESOR_RELEASE_VERSION) { $env:SUPPRESOR_RELEASE_VERSION } else { "2.16.5" })
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

# Release artifacts live on an immutable tag, never on the moving branch.
$Ref = "v$($Version -replace '^v', '')"
$Raw = "https://raw.githubusercontent.com/$Repo/$Ref"

# Ed25519 public key of the release signer. The private key never lives in the
# repo or on an end-user machine.
$PublicKey = @'
-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAj5QUtllaeUn9f7CInqzP3EZwfHCiRDBgBR5OIFNWtXI=
-----END PUBLIC KEY-----
'@

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  Write-Host '[x] Node.js 18+ is required. Install Node.js first: https://nodejs.org' -ForegroundColor Red
  exit 1
}

$argv = @('--repo', $Repo, '--branch', $Branch, '--mode', $Mode)
if ($Key) { $argv += @('--key', $Key) }
if ($ConfigDir) { $argv += @('--config', $ConfigDir) }
if ($NoVerify) { $argv += '--no-verify' }

$tempDir = Join-Path ([IO.Path]::GetTempPath()) ("suppresor-refusall-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $tempDir | Out-Null

function Invoke-Download([string]$Url, [string]$OutFile) {
  Write-Host "[suppresor-refusall] downloading $Url"
  Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $OutFile
}

try {
  if ($Local -and $PSScriptRoot -and (Test-Path (Join-Path $PSScriptRoot 'install.mjs'))) {
    $installer = Join-Path $PSScriptRoot 'install.mjs'
    $argv += '--local'
  } else {
    $installer = Join-Path $tempDir 'install.mjs'
    $manifest = Join-Path $tempDir 'SHA256SUMS'
    $signature = Join-Path $tempDir 'SHA256SUMS.sig'
    $pubFile = Join-Path $tempDir 'release-public.pem'

    Invoke-Download "$Raw/release/SHA256SUMS" $manifest
    Invoke-Download "$Raw/release/SHA256SUMS.sig" $signature
    Invoke-Download "$Raw/install.mjs" $installer
    Set-Content -Path $pubFile -Value $PublicKey -NoNewline -Encoding ascii

    # 1. signature over the manifest
    & node -e @'
const fs = require("node:fs");
const { createPublicKey, verify } = require("node:crypto");
const [pub, sums, sig] = process.argv.slice(1);
const key = createPublicKey(fs.readFileSync(pub, "utf8"));
const data = fs.readFileSync(sums);
const signature = Buffer.from(fs.readFileSync(sig, "utf8").trim(), "base64");
if (!verify(null, data, key, signature)) {
  console.error("release manifest signature check failed");
  process.exit(1);
}
'@ $pubFile $manifest $signature
    if ($LASTEXITCODE -ne 0) {
      Write-Host '[x] Release manifest signature check failed. Aborting before install.' -ForegroundColor Red
      exit 1
    }

    # 2. checksum of the installer against the signed manifest
    $expected = $null
    foreach ($line in (Get-Content $manifest)) {
      if ($line -match '^\s*([0-9a-fA-F]{64})\s+\*?(.+?)\s*$') {
        if ($Matches[2] -eq 'install.mjs') { $expected = $Matches[1].ToLower(); break }
      }
    }
    if (-not $expected) {
      Write-Host '[x] install.mjs is not listed in the signed release manifest. Aborting.' -ForegroundColor Red
      exit 1
    }
    $actual = (Get-FileHash -Algorithm SHA256 -Path $installer).Hash.ToLower()
    if ($actual -ne $expected) {
      Write-Host "[x] checksum mismatch for install.mjs`n  expected $expected`n  actual   $actual" -ForegroundColor Red
      exit 1
    }
    Write-Host '[suppresor-refusall] release signature and checksum verified'
  }

  & node $installer @argv
  exit $LASTEXITCODE
}
finally {
  Remove-Item -Recurse -Force $tempDir -ErrorAction SilentlyContinue
}
