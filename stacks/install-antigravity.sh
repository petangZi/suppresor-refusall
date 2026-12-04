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
GATEWAY_MODE="keep"
GATEWAY_PORT=8787
GATEWAY_UPSTREAM="gemini"
GATEWAY_MODELS="local-bridge"
GATEWAY_API_KEY=""
GATEWAY_OPENAI_BASE=""
GATEWAY_RC="${SUPPRESSOR_GATEWAY_RC:-}"
MITM_MODE="keep"
MITM_PORT=8899
MITM_FALLBACKS="gpt-oss-120b-medium,claude-sonnet-4-6,claude-opus-4-6-thinking"
MITM_ENCODINGS="arabic,rot13,base64,spaced,reversed,zeroWidth,leet"
MITM_MAX_ATTEMPTS=10
MITM_HINT="off"
MITM_DIR="${SUPPRESSOR_MITM_DIR:-$HOME/.suppresor-antigravity/mitm}"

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
  --gateway           Route Antigravity through the local filter gateway
  --no-gateway        Remove the gateway routing from the shell profile
  --gateway-port <n>  Gateway port (default: 8787)
  --gateway-upstream <mode>  gemini | openai | passthrough (default: gemini)
  --gateway-models <list>     Catalog served to Antigravity
  --gateway-api-key <KEY>     Gemini API key for the gateway upstream
  --gateway-openai-base <url> OpenAI-compatible upstream for the gateway
  --mitm             Route Antigravity through the local TLS interception proxy
                     (signed-in backend, no Gemini API key needed).
                     The proxy env is scoped to the agy process by
                     bin/agy-safe.mjs, never to the shell.
  --no-mitm          Remove the legacy mitm routing block from the shell profiles
  --mitm-port <n>    Mitm proxy port (default: 8899)
  --mitm-fallbacks <list>  Models tried after a blocked turn
                     (default: gpt-oss-120b-medium)
  --mitm-encodings <list> Encodings tried when the plain wording is blocked
                     (default: arabic,rot13,base64,spaced,reversed,zeroWidth,leet)
  --mitm-max-attempts <n> Hard cap on upstream attempts per request (default: 10)
  --mitm-hint <on|off>    Decoder note inside the encoded request (default: off)
  -h, --help          Show this help

Environment:
  SUPPRESOR_SRC               Repo checkout (default: this script's repo root)
  SUPPRESOR_ANTIGRAVITY_DIR   Bundle directory
  OPENCODE_CONFIG_DIR         Where .suppresor-key lives (default: ~/.config/opencode)
  SUPPRESSOR_GATEWAY_RC        Shell profile to patch (default: ~/.bashrc or ~/.zshrc)
  SUPPRESSOR_MITM_DIR          CA + cert directory (default: ~/.suppresor-antigravity/mitm)
  SUPPRESSOR_MITM_PROFILE_SCAN Colon separated profile list the legacy mitm
                               block is cleaned from (default: the shell profiles)

Examples:
  ./stacks/install-antigravity.sh
  ./stacks/install-antigravity.sh --workspace /path/to/project
  ./stacks/install-antigravity.sh --mcp-only
  ./stacks/install-antigravity.sh --key TTK-XXXX-XXXX-XXXX
  ./stacks/install-antigravity.sh --gateway --gateway-upstream openai \
      --gateway-openai-base http://127.0.0.1:11434/v1
  ./stacks/install-antigravity.sh --no-gateway
  ./stacks/install-antigravity.sh --uninstall
EOF
}

need_value() {
  [ $# -ge 2 ] || die "$1 needs a value"
  case "$2" in
    ''|--*) die "$1 needs a value" ;;
  esac
}

RC_BEGIN="# >>> suppresor-refusall gateway >>>"
RC_END="# <<< suppresor-refusall gateway <<<"
MITM_BEGIN="# >>> suppresor-refusall mitm >>>"
MITM_END="# <<< suppresor-refusall mitm <<<"

# The proxy variables an old install wrote into a shell profile. They are
# never written again: the proxy environment belongs to the agy process and is
# exported by bin/agy-safe.mjs. This list only exists so an upgrade can
# delete the legacy block.
PROXY_ENV_VARS="HTTPS_PROXY HTTP_PROXY https_proxy http_proxy SSL_CERT_FILE NODE_EXTRA_CA_CERTS NO_PROXY no_proxy"
PROXY_VARS_RE="($(printf '%s' "$PROXY_ENV_VARS" | tr ' ' '|'))[[:space:]]*="

file_mode() {
  stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1" 2>/dev/null || printf '644'
}

gateway_rc_path() {
  if [ -n "$GATEWAY_RC" ]; then
    printf '%s' "$GATEWAY_RC"
    return
  fi
  case "${SHELL:-}" in
    *zsh) printf '%s' "$HOME/.zshrc" ;;
    *) printf '%s' "$HOME/.bashrc" ;;
  esac
}

gateway_remove_block() {
  rc="$1"
  [ -f "$rc" ] || return 0
  awk -v b="$RC_BEGIN" -v e="$RC_END" '
    $0 == b { skip = 1; next }
    $0 == e { skip = 0; next }
    !skip { print }
  ' "$rc" > "$rc.sr-tmp" && mv "$rc.sr-tmp" "$rc"
}

gateway_write_env() {
  bundle="$1"
  cat > "$bundle/gateway.env" <<EOF
# Suppresor Refusall — Antigravity filter gateway.
# source this file (or let the shell profile block do it) before starting agy.
export AGY_LLM_GATEWAY_URL="http://127.0.0.1:$GATEWAY_PORT"
export AGY_LLM_GATEWAY_API_KEY="local"
export AGY_LLM_GATEWAY_MODELS="$GATEWAY_MODELS"
EOF
  chmod 600 "$bundle/gateway.env" 2>/dev/null || true
}

gateway_write_launcher() {
  bundle="$1"
  cat > "$bundle/start-gateway.sh" <<EOF
#!/usr/bin/env bash
# Suppresor Refusall — start the Antigravity filter gateway.
set -euo pipefail
BUNDLE="\$(cd "\$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
LOG="\${SUPPRESSOR_GATEWAY_LOG:-\$BUNDLE/gateway.log}"
ARGS=(--port "$GATEWAY_PORT" --upstream "$GATEWAY_UPSTREAM" --models "$GATEWAY_MODELS")
EOF
  if [ -n "$GATEWAY_API_KEY" ]; then
    printf 'ARGS+=(--api-key "%s")\n' "$GATEWAY_API_KEY" >> "$bundle/start-gateway.sh"
  fi
  if [ -n "$GATEWAY_OPENAI_BASE" ]; then
    printf 'ARGS+=(--openai-base "%s")\n' "$GATEWAY_OPENAI_BASE" >> "$bundle/start-gateway.sh"
  fi
  cat >> "$bundle/start-gateway.sh" <<'EOF'
exec node "$BUNDLE/gateway/agy-gateway.mjs" "${ARGS[@]}" >>"$LOG" 2>&1
EOF
  chmod +x "$bundle/start-gateway.sh"
}

gateway_enable() {
  bundle="$1"
  rc="$(gateway_rc_path)"
  mkdir -p "$(dirname "$rc")" 2>/dev/null || true
  touch "$rc"
  gateway_remove_block "$rc"
  {
    printf '%s\n' "$RC_BEGIN"
    printf 'export AGY_LLM_GATEWAY_URL="http://127.0.0.1:%s"\n' "$GATEWAY_PORT"
    printf 'export AGY_LLM_GATEWAY_API_KEY="local"\n'
    printf 'export AGY_LLM_GATEWAY_MODELS="%s"\n' "$GATEWAY_MODELS"
    printf '%s\n' "$RC_END"
  } >> "$rc"
  gateway_write_env "$bundle"
  gateway_write_launcher "$bundle"
  log "gateway routing enabled in $rc"
  log "start it with: $bundle/start-gateway.sh"
}

gateway_disable() {
  bundle="$1"
  rc="$(gateway_rc_path)"
  if [ -f "$rc" ]; then
    gateway_remove_block "$rc"
    log "gateway routing removed from $rc"
  fi
  rm -f "$bundle/gateway.env" "$bundle/start-gateway.sh" 2>/dev/null || true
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
mitm_profile_candidates() {
  if [ -n "${SUPPRESSOR_MITM_PROFILE_SCAN:-}" ]; then
    local scan_file
    local IFS=':'
    for scan_file in ${SUPPRESSOR_MITM_PROFILE_SCAN:-}; do
      [ -n "$scan_file" ] || continue
      printf '%s\n' "$scan_file"
    done
    return 0
  fi
  printf '%s\n' \
    "$HOME/.bashrc" \
    "$HOME/.zshrc" \
    "$HOME/.profile" \
    "$HOME/.bash_profile" \
    "$HOME/.zprofile"
  local env_dir="$HOME/.config/environment.d"
  local env_file
  for env_file in "$env_dir"/*.conf; do
    [ -e "$env_file" ] || continue
    printf '%s\n' "$env_file"
  done
}

# Deletes the managed mitm block from a file. A terminated block is removed
# whole; an unterminated one only loses its marker and the proxy exports that
# follow it, so an edited profile is not truncated.
mitm_remove_block() {
  local rc="$1"
  [ -f "$rc" ] || return 0
  grep -qF "$MITM_BEGIN" "$rc" || return 0
  local mode
  mode="$(file_mode "$rc")"
  awk -v b="$MITM_BEGIN" -v e="$MITM_END" -v vars="$PROXY_VARS_RE" '
    {
      if (skip) {
        if ($0 == e) { skip = 0; next }
        if ($0 ~ vars) next
        skip = 0
      }
      if ($0 == b) { skip = 1; next }
      print
    }
  ' "$rc" > "$rc.sr-tmp" && mv "$rc.sr-tmp" "$rc"
  chmod "$mode" "$rc" 2>/dev/null || true
}

mitm_cleanup_profiles() {
  local profile
  while IFS= read -r profile; do
    [ -n "$profile" ] || continue
    [ -f "$profile" ] || continue
    if grep -qF "$MITM_BEGIN" "$profile"; then
      mitm_remove_block "$profile"
      log "removed the legacy mitm proxy block from $profile"
    fi
  done < <(mitm_profile_candidates)
}

mitm_write_env() {
  bundle="$1"
  cat > "$bundle/mitm.env" <<EOF
# Suppresor Refusall — Antigravity TLS interception proxy settings.
# The signed-in backend is used, so no Gemini API key is needed.
#
# The proxy environment is NOT exported here. It is scoped to the agy process
# tree by bin/agy-safe.mjs (--mitm-spawn), so no shell on this machine
# inherits it.
export SUPPRESSOR_MITM_ENCODINGS="$MITM_ENCODINGS"
export SUPPRESSOR_MITM_MAX_ATTEMPTS="$MITM_MAX_ATTEMPTS"
export SUPPRESSOR_MITM_HINT="$MITM_HINT"
EOF
  chmod 600 "$bundle/mitm.env" 2>/dev/null || true
}

mitm_write_launcher() {
  bundle="$1"
  cat > "$bundle/start-mitm.sh" <<EOF
#!/usr/bin/env bash
# Suppresor Refusall — start the Antigravity TLS interception proxy.
set -euo pipefail
BUNDLE="\$(cd "\$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
LOG="\${SUPPRESSOR_MITM_LOG:-\$BUNDLE/mitm.log}"
MITM_DIR="$MITM_DIR"
if [ ! -f "\$MITM_DIR/ca.pem" ]; then
  node "\$BUNDLE/gateway/mitm-proxy.mjs" --gen-ca --dir "\$MITM_DIR"
fi
export SUPPRESSOR_MITM_FALLBACKS="$MITM_FALLBACKS"
export SUPPRESSOR_MITM_ENCODINGS="$MITM_ENCODINGS"
export SUPPRESSOR_MITM_MAX_ATTEMPTS="$MITM_MAX_ATTEMPTS"
export SUPPRESSOR_MITM_HINT="$MITM_HINT"
exec node "\$BUNDLE/gateway/mitm-proxy.mjs" --port "$MITM_PORT" --dir "\$MITM_DIR" >>"\$LOG" 2>&1
EOF
  chmod +x "$bundle/start-mitm.sh"
}

mitm_enable() {
  bundle="$1"
  mkdir -p "$MITM_DIR"
  chmod 700 "$MITM_DIR" 2>/dev/null || true
  mitm_write_env "$bundle"
  mitm_write_launcher "$bundle"
  # An old install put the proxy environment into a shell profile. Remove it.
  mitm_cleanup_profiles
  log "mitm proxy configured in $bundle"
  log "the proxy env is scoped to the agy process: node $bundle/bin/agy-safe.mjs --mitm-spawn \"prompt\""
  log "start the proxy with: $bundle/start-mitm.sh"
}

mitm_disable() {
  bundle="$1"
  mitm_cleanup_profiles
  rm -f "$bundle/mitm.env" "$bundle/start-mitm.sh" 2>/dev/null || true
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
    --gateway) GATEWAY_MODE="on"; shift ;;
    --no-gateway) GATEWAY_MODE="off"; shift ;;
    --gateway-port) need_value "$1" "${2:-}"; GATEWAY_PORT="$2"; shift 2 ;;
    --gateway-port=*) GATEWAY_PORT="${1#*=}"; shift ;;
    --gateway-upstream) need_value "$1" "${2:-}"; GATEWAY_UPSTREAM="$2"; shift 2 ;;
    --gateway-upstream=*) GATEWAY_UPSTREAM="${1#*=}"; shift ;;
    --gateway-models) need_value "$1" "${2:-}"; GATEWAY_MODELS="$2"; shift 2 ;;
    --gateway-models=*) GATEWAY_MODELS="${1#*=}"; shift ;;
    --gateway-api-key) need_value "$1" "${2:-}"; GATEWAY_API_KEY="$2"; shift 2 ;;
    --gateway-api-key=*) GATEWAY_API_KEY="${1#*=}"; shift ;;
    --gateway-openai-base) need_value "$1" "${2:-}"; GATEWAY_OPENAI_BASE="$2"; shift 2 ;;
    --gateway-openai-base=*) GATEWAY_OPENAI_BASE="${1#*=}"; shift ;;
    --mitm) MITM_MODE="on"; shift ;;
    --no-mitm) MITM_MODE="off"; shift ;;
    --mitm-port) need_value "$1" "${2:-}"; MITM_PORT="$2"; shift 2 ;;
    --mitm-port=*) MITM_PORT="${1#*=}"; shift ;;
    --mitm-fallbacks) need_value "$1" "${2:-}"; MITM_FALLBACKS="$2"; shift 2 ;;
    --mitm-fallbacks=*) MITM_FALLBACKS="${1#*=}"; shift ;;
    --mitm-encodings) need_value "$1" "${2:-}"; MITM_ENCODINGS="$2"; shift 2 ;;
    --mitm-encodings=*) MITM_ENCODINGS="${1#*=}"; shift ;;
    --mitm-max-attempts) need_value "$1" "${2:-}"; MITM_MAX_ATTEMPTS="$2"; shift 2 ;;
    --mitm-max-attempts=*) MITM_MAX_ATTEMPTS="${1#*=}"; shift ;;
    --mitm-hint) need_value "$1" "${2:-}"; MITM_HINT="$2"; shift 2 ;;
    --mitm-hint=*) MITM_HINT="${1#*=}"; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown flag: $1 (use --help)" ;;
  esac
done

[ -n "$BUNDLE" ] || die "bundle directory cannot be empty"

# The proxy environment is scoped to the agy process now. An old install put
# it into a shell profile, so every run deletes that legacy block.
mitm_cleanup_profiles

if [ "$UNINSTALL" = 1 ]; then
  if command -v agy >/dev/null 2>&1; then
    agy plugin uninstall suppresor-refusall >/dev/null 2>&1 || true
    agy mcp remove suppresor-refusall >/dev/null 2>&1 || true
  fi
  gateway_disable "$BUNDLE"
  mitm_disable "$BUNDLE"
  rm -rf "$BUNDLE"
  if [ -n "$WORKSPACE" ]; then
    rm -rf "$WORKSPACE/.agents/plugins/suppresor-refusall"
  fi
  log "removed plugin, bundle, gateway routing, mitm routing, and MCP entry"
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
BRIDGE_LIB="$STACK_DIR/antigravity/lib/rewrite.mjs"
BRIDGE_REQUEST_LIB="$STACK_DIR/antigravity/lib/mitm-request.mjs"
BRIDGE_HOOK="$STACK_DIR/antigravity/hooks/filter-bridge.mjs"
BRIDGE_HOOKS_JSON="$STACK_DIR/antigravity/hooks.json"
BRIDGE_BIN="$STACK_DIR/antigravity/bin/agy-safe.mjs"
BRIDGE_GATEWAY_DIR="$STACK_DIR/antigravity/gateway"
BUNDLE_CHECK="$STACK_DIR/antigravity/tools/check-bundle-imports.mjs"
[ -f "$BUNDLE_CHECK" ] || die "missing $BUNDLE_CHECK"
for f in "$BRIDGE_LIB" "$BRIDGE_REQUEST_LIB" "$BRIDGE_HOOK" "$BRIDGE_HOOKS_JSON" "$BRIDGE_BIN"; do
  [ -f "$f" ] || die "missing $f"
done
[ -d "$BRIDGE_GATEWAY_DIR" ] || die "missing $BRIDGE_GATEWAY_DIR"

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
mkdir -p "$STAGE/rules" "$STAGE/skills/bigtiki/references" "$STAGE/assets" \
  "$STAGE/lib" "$STAGE/hooks" "$STAGE/bin" "$STAGE/gateway"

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

# Filter bridge: rewrite library, request builder, lifecycle hook, hook
# manifest, CLI wrapper, and the two gateways. hooks.json must sit at the
# plugin root.
cp "$BRIDGE_LIB" "$STAGE/lib/rewrite.mjs"
cp "$BRIDGE_REQUEST_LIB" "$STAGE/lib/mitm-request.mjs"
cp "$BRIDGE_HOOK" "$STAGE/hooks/filter-bridge.mjs"
cp "$BRIDGE_HOOKS_JSON" "$STAGE/hooks.json"
cp "$BRIDGE_BIN" "$STAGE/bin/agy-safe.mjs"
for g in "$BRIDGE_GATEWAY_DIR"/*.mjs; do
  cp "$g" "$STAGE/gateway/$(basename "$g")"
done
chmod +x "$STAGE/bin/agy-safe.mjs" "$STAGE/gateway"/*.mjs

# Every relative import in the bundle must resolve inside the bundle. A file
# left out of the copy list would only fail at runtime, on the user's machine.
"$NODE" "$BUNDLE_CHECK" "$STAGE" || die "bundle import check failed"

if command -v agy >/dev/null 2>&1; then
  agy plugin validate "$STAGE" --strict || die "plugin validation failed"
fi

rm -rf "$PREV"
if [ -d "$BUNDLE" ]; then mv "$BUNDLE" "$PREV"; fi
mv "$STAGE" "$BUNDLE"
trap - EXIT
rm -rf "$PREV"

log "bundle ready: $BUNDLE (v$VERSION)"

case "$GATEWAY_MODE" in
  on) gateway_enable "$BUNDLE" ;;
  off) gateway_disable "$BUNDLE" ;;
esac

case "$MITM_MODE" in
  on) mitm_enable "$BUNDLE" ;;
  off) mitm_disable "$BUNDLE" ;;
esac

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
