#!/usr/bin/env bash
# Suppresor Refusall by Redz — Unix bootstrap.
# The real installer is install.mjs so Windows, macOS, Linux, and Termux share
# one code path.
#
#   curl -fsSL https://raw.githubusercontent.com/petangZi/suppresor-refusall/main/install.sh | bash -s -- --key TTK-XXXX-XXXX-XXXX
#   bash install.sh --local --key TTK-XXXX-XXXX-XXXX
#
# The bootstrap never runs code it has not verified: the installer and the
# release manifest are downloaded from the immutable release tag v<version>,
# the manifest signature is checked with the embedded release public key, and
# the installer is checked against the signed SHA-256 manifest before node
# executes it.

set -euo pipefail

REPO="petangZi/suppresor-refusall"
BRANCH="main"
# Pinned release. The release process bumps this constant and tags the repo.
VERSION="${SUPPRESSOR_RELEASE_VERSION:-2.16.5}"
LOCAL_MODE=false
ARGS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --local) LOCAL_MODE=true; shift ;;
    --repo) REPO="${2:-}"; shift 2 ;;
    --branch) BRANCH="${2:-}"; shift 2 ;;
    --version) VERSION="${2:-}"; shift 2 ;;
    *) ARGS+=("$1"); shift ;;
  esac
done

VERSION="${VERSION#v}"
TAG="v${VERSION}"

if ! command -v node >/dev/null 2>&1; then
  echo "[✗] Node.js 18+ is required. Install Node.js first: https://nodejs.org" >&2
  exit 1
fi

SCRIPT_DIR=""
if [[ -n "${BASH_SOURCE[0]:-}" ]]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

if [[ "$LOCAL_MODE" == "true" && -n "$SCRIPT_DIR" && -f "$SCRIPT_DIR/install.mjs" ]]; then
  node "$SCRIPT_DIR/install.mjs" --local --repo "$REPO" --branch "$BRANCH" ${ARGS[@]+"${ARGS[@]}"}
  exit $?
fi

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/suppresor-refusall.XXXXXX")"
cleanup() { rm -rf "$TMP_DIR"; }
trap cleanup EXIT

if ! command -v curl >/dev/null 2>&1; then
  echo "[✗] curl is required to bootstrap the installer." >&2
  exit 1
fi

RAW_BASE="https://raw.githubusercontent.com/$REPO"
echo "[suppresor-refusall] fetching the signed release $TAG"

curl -fsSL "$RAW_BASE/$TAG/release/SHA256SUMS" -o "$TMP_DIR/SHA256SUMS"
curl -fsSL "$RAW_BASE/$TAG/release/SHA256SUMS.sig" -o "$TMP_DIR/SHA256SUMS.sig"
curl -fsSL "$RAW_BASE/$TAG/install.mjs" -o "$TMP_DIR/install.mjs"

cat > "$TMP_DIR/release-public.pem" <<'PEM'
-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAj5QUtllaeUn9f7CInqzP3EZwfHCiRDBgBR5OIFNWtXI=
-----END PUBLIC KEY-----
PEM

node -e '
const fs = require("node:fs");
const { createPublicKey, verify } = require("node:crypto");
const [keyPath, manifestPath, signaturePath] = process.argv.slice(1);
try {
  const key = createPublicKey(fs.readFileSync(keyPath, "utf8"));
  const manifest = fs.readFileSync(manifestPath);
  const signature = Buffer.from(fs.readFileSync(signaturePath, "utf8").trim(), "base64");
  if (signature.length !== 64) throw new Error("signature is not a raw Ed25519 signature");
  if (!verify(null, manifest, key, signature)) throw new Error("signature does not match the manifest");
} catch (error) {
  console.error("[✗] release manifest signature verification failed: " + error.message);
  process.exit(1);
}
' "$TMP_DIR/release-public.pem" "$TMP_DIR/SHA256SUMS" "$TMP_DIR/SHA256SUMS.sig"

EXPECTED="$(awk '$2 == "install.mjs" { print $1; exit }' "$TMP_DIR/SHA256SUMS")"
if [[ -z "$EXPECTED" ]]; then
  echo "[✗] install.mjs is not listed in the signed release manifest" >&2
  exit 1
fi

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL="$(sha256sum "$TMP_DIR/install.mjs" | awk '{ print $1 }')"
elif command -v shasum >/dev/null 2>&1; then
  ACTUAL="$(shasum -a 256 "$TMP_DIR/install.mjs" | awk '{ print $1 }')"
else
  echo "[✗] sha256sum (or shasum) is required to verify the installer" >&2
  exit 1
fi

if [[ "$ACTUAL" != "$EXPECTED" ]]; then
  echo "[✗] checksum mismatch: install.mjs" >&2
  exit 1
fi

echo "[suppresor-refusall] release $TAG verified, running the installer"
node "$TMP_DIR/install.mjs" --repo "$REPO" --branch "$BRANCH" --version "$VERSION" ${ARGS[@]+"${ARGS[@]}"}
