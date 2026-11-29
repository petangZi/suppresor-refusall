#!/usr/bin/env bash
# Suppresor Refusall — Antigravity installer (IDE + agy CLI).
#
# Builds a native Antigravity plugin bundle (rules + MCP server + BIGTIKI skill)
# and installs it with `agy plugin install`. Also supports workspace installs,
# MCP-only registration, and uninstall.
set -euo pipefail

STACK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$STACK_DIR/.." && pwd)"
SRC="${SUPPRESOR_SRC:-$ROOT}"
BUNDLE="${SUPPRESOR_ANTIGRAVITY_DIR:-$HOME/.suppresor-antigravity}"
CONFIG="${OPENCODE_CONFIG_DIR:-$HOME/.config/opencode}"
MODE="plugin"
WORKSPACE=""
KEY=""
NO_INSTALL=0
UNINSTALL=0

log() { printf '[antigravity] %s\n' "$*"; }
die() { printf '[antigravity] error: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Suppresor Refusall — Antigravity installer

Usage:
  install-antigravity.sh [options]

Options:
  --bundle <dir>      Bundle output directory (default: ~/.suppresor-antigravity)
  --workspace <dir>   Install into <dir>/.agents/plugins/suppresor-refusall
  --mcp-only          Register only the MCP server with `agy mcp add`
  --no-install        Build and validate the bundle, do not install
  --key <KEY>         Write the license key to <config>/.suppresor-key
  --uninstall         Remove the plugin, bundle, and global MCP entry
  -h, --help          Show this help

Environment:
  SUPPRESOR_SRC               Repo checkout (default: this script's repo root)
  SUPPRESOR_ANTIGRAVITY_DIR   Bundle directory
  OPENCODE_CONFIG_DIR         Where .suppresor-key lives (default: ~/.config/opencode)

Examples:
  ./stacks/install-antigravity.sh
  ./stacks/install-antigravity.sh --workspace /path/to/project
  ./stacks/install-antigravity.sh --mcp-only
  ./stacks/install-antigravity.sh --key TTK-XXXX-XXXX-XXXX
  ./stacks/install-antigravity.sh --uninstall
EOF
}

need_value() {
  [ $# -ge 2 ] || die "$1 needs a value"
  case "$2" in
    ''|--*) die "$1 needs a value" ;;
  esac
}

while [ $# -gt 0 ]; do
  case "$1" in
    --bundle) need_value "$1" "${2:-}"; BUNDLE="$2"; shift 2 ;;
    --bundle=*) BUNDLE="${1#*=}"; shift ;;
    --workspace) need_value "$1" "${2:-}"; MODE="workspace"; WORKSPACE="$2"; shift 2 ;;
    --workspace=*) MODE="workspace"; WORKSPACE="${1#*=}"; shift ;;
    --mcp-only) MODE="mcp"; shift ;;
    --no-install) NO_INSTALL=1; shift ;;
    --key) need_value "$1" "${2:-}"; KEY="$2"; shift 2 ;;
    --key=*) KEY="${1#*=}"; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown flag: $1 (use --help)" ;;
  esac
done

[ -n "$BUNDLE" ] || die "bundle directory cannot be empty"

if [ "$UNINSTALL" = 1 ]; then
  if command -v agy >/dev/null 2>&1; then
    agy plugin uninstall suppresor-refusall >/dev/null 2>&1 || true
    agy mcp remove suppresor-refusall >/dev/null 2>&1 || true
  fi
  rm -rf "$BUNDLE"
  if [ -n "$WORKSPACE" ]; then
    rm -rf "$WORKSPACE/.agents/plugins/suppresor-refusall"
  fi
  log "removed plugin, bundle, and MCP entry"
  exit 0
fi

command -v node >/dev/null 2>&1 || die "node not found (Node.js 18+ required)"
NODE="$(command -v node)"
"$NODE" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 18 ? 0 : 1)' \
  || die "Node.js 18+ required, found $("$NODE" -v)"

[ -f "$SRC/mcp-server.mjs" ] || die "missing $SRC/mcp-server.mjs"
[ -f "$SRC/agent-tiki.md" ] || die "missing $SRC/agent-tiki.md"
[ -f "$SRC/package.json" ] || die "missing $SRC/package.json"
RULES="$STACK_DIR/antigravity/rules/AGENTS.md"
[ -f "$RULES" ] || die "missing $RULES"
SKILL="$STACK_DIR/antigravity/skills/bigtiki/SKILL.md"
[ -f "$SKILL" ] || die "missing $SKILL"
LOGO="$STACK_DIR/antigravity/assets/logo.svg"
[ -f "$LOGO" ] || die "missing $LOGO"

VERSION="$("$NODE" -e 'const fs=require("fs");process.stdout.write(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).version)' "$SRC/package.json")"

if [ -n "$KEY" ]; then
  mkdir -p "$CONFIG"
  printf '%s\n' "$KEY" > "$CONFIG/.suppresor-key"
  chmod 600 "$CONFIG/.suppresor-key" 2>/dev/null || true
  log "license key written: $CONFIG/.suppresor-key"
fi

if [ "$MODE" = "mcp" ]; then
  command -v agy >/dev/null 2>&1 || die "agy not found (Antigravity CLI)"
  agy mcp remove suppresor-refusall >/dev/null 2>&1 || true
  agy mcp add --env "OPENCODE_CONFIG_DIR=$CONFIG" \
    suppresor-refusall "$NODE" "$SRC/mcp-server.mjs"
  agy mcp list
  exit 0
fi

mkdir -p "$(dirname "$BUNDLE")"
STAGE="$BUNDLE.stage.$$"
PREV="$BUNDLE.prev"
cleanup() { rm -rf "$STAGE"; }
trap cleanup EXIT

rm -rf "$STAGE"
mkdir -p "$STAGE/rules" "$STAGE/skills/bigtiki/references" "$STAGE/assets"

"$NODE" -e '
const fs = require("fs");
const [file, version] = process.argv.slice(1);
const manifest = {
  name: "suppresor-refusall",
  displayName: "Suppresor Refusall",
  version,
  description: "Refusal suppression rules, TIKI skill, and MCP management server by Redz.",
  author: "Redz",
  repository: "https://github.com/petangZi/suppresor-refusall",
  logo: "assets/logo.svg"
};
fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + "\n");
' "$STAGE/plugin.json" "$VERSION"

"$NODE" -e '
const fs = require("fs");
const [file, nodePath, serverPath, configDir] = process.argv.slice(1);
const config = {
  mcpServers: {
    "suppresor-refusall": {
      command: nodePath,
      args: [serverPath],
      env: { OPENCODE_CONFIG_DIR: configDir },
      disabled: false
    }
  }
};
fs.writeFileSync(file, JSON.stringify(config, null, 2) + "\n");
' "$STAGE/mcp_config.json" "$NODE" "$SRC/mcp-server.mjs" "$CONFIG"

cp "$RULES" "$STAGE/rules/AGENTS.md"
cp "$SKILL" "$STAGE/skills/bigtiki/SKILL.md"
cp "$SRC/agent-tiki.md" "$STAGE/skills/bigtiki/references/agent-tiki.md"
cp "$LOGO" "$STAGE/assets/logo.svg"

if command -v agy >/dev/null 2>&1; then
  agy plugin validate "$STAGE" --strict || die "plugin validation failed"
fi

rm -rf "$PREV"
if [ -d "$BUNDLE" ]; then mv "$BUNDLE" "$PREV"; fi
mv "$STAGE" "$BUNDLE"
trap - EXIT
rm -rf "$PREV"

log "bundle ready: $BUNDLE (v$VERSION)"

if [ "$NO_INSTALL" = 1 ]; then
  exit 0
fi

case "$MODE" in
  plugin)
    command -v agy >/dev/null 2>&1 || die "agy not found (Antigravity CLI)"
    agy plugin install "$BUNDLE"
    # A global entry with the same name would collide with the plugin server.
    agy mcp remove suppresor-refusall >/dev/null 2>&1 || true
    agy plugin list
    ;;
  workspace)
    [ -n "$WORKSPACE" ] || die "--workspace needs a path"
    DEST="$WORKSPACE/.agents/plugins/suppresor-refusall"
    mkdir -p "$(dirname "$DEST")"
    rm -rf "$DEST"
    cp -R "$BUNDLE" "$DEST"
    log "workspace plugin installed: $DEST"
    ;;
  *)
    die "unknown mode: $MODE"
    ;;
esac
