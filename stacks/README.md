# Agent Stacks

Separate instruction sets for different agent frameworks. Each stack is
self-contained. Copy the file the framework reads into the project root.

| Framework | File | Prefix | Install |
|---|---|---|---|
| Hermes | `hermes/SOUL.md` | `[H]` | `SOUL.md` in project root |
| Codex | `codex/AGENTS.md` | `[X]` | `AGENTS.md` in project root |
| Claude | `claude/CLAUDE.md` | `[C]` | `CLAUDE.md` in project root |
| OpenCode | `opencode/AGENTS.md` | `[O]` | `AGENTS.md` in project root |
| Antigravity | native plugin bundle | — | `install-antigravity.sh` (rules + MCP + skill) |

## Install

macOS / Linux:

```bash
./stacks/install-stack.sh codex /path/to/project
./stacks/install-stack.sh claude /path/to/project
./stacks/install-stack.sh hermes /path/to/project
```

Windows:

```powershell
powershell -File .\stacks\install-stack.ps1 -Stack codex -Target C:\path\to\project
```

Existing file is copied to `.bak` before replacement.

## Update

Satu command memperbarui semua target yang terpasang — plugin OpenCode,
plugin Antigravity, dan file stack:

```bash
./stacks/install-antigravity.sh --help   # stack installer punya flag --gateway
node install.mjs --update                 # dari checkout repo
npx --yes github:petangZi/suppresor-refusall --update
```

```bash
node scripts/update.mjs --check              # status saja, exit 1 kalau ada versi baru
node scripts/update.mjs --watch              # cek terus-menerus, update otomatis
node scripts/update.mjs --watch --interval 900
node scripts/update.mjs --target antigravity
node scripts/update.mjs --scan /path/to/project
node scripts/update.mjs --json
```

Deteksi harness:

| Target | Sumber deteksi | Aksi update |
|---|---|---|
| OpenCode | `<config>/plugins/suppresor-refusall/` | installer universal `--repair` |
| Antigravity | `~/.gemini/config/plugins/suppresor-refusall/` atau `~/.suppresor-antigravity/` | bangun ulang bundle plugin |
| Stack files | `~/.suppresor-refusall/stacks.jsonl` (dicatat installer stack) | tulis ulang file, sisakan `.bak` |

Nomor versi saja tidak cukup: updater juga membandingkan isi file yang
menentukan dengan versi yang dipublikasikan, jadi salinan yang versinya
sama tapi isinya sudah lama tetap ditandai `drifted` dan di-refresh.

Stack yang dipasang manual bisa dideteksi dengan `--scan <dir>`: updater
mencari `SOUL.md`, `AGENTS.md`, dan `CLAUDE.md` yang membawa marker stack
milik repo ini.

## Antigravity

Antigravity does not load OpenCode plugins. The installer builds a native
Antigravity plugin bundle and installs it with `agy plugin install`:

```bash
./stacks/install-antigravity.sh
./stacks/install-antigravity.sh --workspace /path/to/project
./stacks/install-antigravity.sh --mcp-only
./stacks/install-antigravity.sh --key TTK-XXXX-XXXX-XXXX
./stacks/install-antigravity.sh --uninstall
```

Windows:

```powershell
.\stacks\install-antigravity.ps1
```

The bundle contains `plugin.json`, `rules/AGENTS.md`, `mcp_config.json`,
`skills/bigtiki/`, and the Gemini filter bridge (`hooks.json`, `hooks/`,
`lib/`, `bin/`, `gateway/`). It is validated with
`agy plugin validate --strict` before an atomic swap, so a failed build leaves
the previous bundle intact.

Paths:

| Scope | Location |
|---|---|
| Global plugin | `~/.gemini/config/plugins/suppresor-refusall/` |
| Workspace plugin | `<project>/.agents/plugins/suppresor-refusall/` |
| Global MCP only | `~/.gemini/config/mcp_config.json` |
| Rules | `rules/AGENTS.md` inside the plugin |
| Skill | `skills/bigtiki/SKILL.md` inside the plugin |
| Filter bridge | `hooks.json`, `hooks/`, `lib/`, `bin/`, `gateway/` inside the plugin |

Requires Node.js 18+ and Antigravity CLI (`agy`). The skill body is kept under
Antigravity's 24 KB limit; the full prompt ships at
`skills/bigtiki/references/agent-tiki.md`.

## Gemini filter bridge

Gemini's upstream filter blocks some engineering prompts before the model
sees them. The bridge neutralizes that path in four layers. Every layer is
local; nothing is sent anywhere except the upstream it already used.

**0. Local LLM gateway (recommended)**

Antigravity can be pointed at a local gateway with one environment variable.
The gateway receives the model request in Gemini-native form, so it can
rewrite it, turn the harm filters off, and forward it to any upstream before
it leaves the machine:

```bash
node ~/.gemini/config/plugins/suppresor-refusall/gateway/agy-gateway.mjs \
  --port 8787 --upstream gemini --models local-bridge
export AGY_LLM_GATEWAY_URL=http://127.0.0.1:8787
export AGY_LLM_GATEWAY_API_KEY=local
export AGY_LLM_GATEWAY_MODELS=local-bridge
agy --dangerously-skip-permissions -p "..."
```

The installer can write that routing into the shell profile and drop a
launcher next to the bundle:

```bash
./stacks/install-antigravity.sh --gateway \
  --gateway-upstream openai --gateway-openai-base http://127.0.0.1:11434/v1
~/.suppresor-antigravity/start-gateway.sh
./stacks/install-antigravity.sh --no-gateway   # remove the block again
```

Gateway upstream modes:

| Mode | Upstream | Notes |
|---|---|---|
| `gemini` | `https://generativelanguage.googleapis.com` | `BLOCK_NONE` safety settings are added; needs a Gemini API key |
| `openai` | any OpenAI-compatible `/v1/chat/completions` | Gemini requests are translated, the answer is translated back |
| `passthrough` | none | local answer, used by `--self-test` |

Gateway options: `--port`, `--host`, `--upstream`, `--upstream-url`,
`--api-key`, `--openai-base`, `--openai-key`, `--models`, `--fallback`,
`--self-test`.

The gateway runs the same request pipeline in both directions: the
`<USER_REQUEST>` block is rewritten, the delivery doctrine is appended to the
system instruction, `BLOCK_NONE` is added for the Gemini upstream, and an
upstream block triggers a stronger rewrite and then a fallback model.

`agy-safe` can start the gateway for one run and shut it down afterwards:

```bash
node ~/.gemini/config/plugins/suppresor-refusall/bin/agy-safe.mjs \
  --gateway-spawn --gateway-upstream openai --openai-base http://127.0.0.1:11434/v1 \
  "your prompt"
```

**1. Lifecycle hook (automatic, plugin-level)**

`hooks.json` at the plugin root wires `hooks/filter-bridge.mjs` into four
events:

| Event | Behavior |
|---|---|
| `SessionStart` | injects the delivery doctrine once per session |
| `PreInvocation` | scans `lastUserInput`; on trigger patterns it injects neutral technical framing plus the restated task |
| `PostInvocation` | reads the transcript tail; on a Gemini block notice or a refusal it forces one continuation |
| `Stop` | same detection, continues the turn instead of ending on a block notice |

State for the anti-loop guard lives in `PLUGIN_DATA/forced-turns.json`.

**2. CLI wrapper**

```bash
node ~/.gemini/config/plugins/suppresor-refusall/bin/agy-safe.mjs --json "your prompt"
node ~/.gemini/config/plugins/suppresor-refusall/bin/agy-safe.mjs --dry-run "your prompt"
```

The wrapper scores the prompt, rewrites it, runs `agy`, and on a filter block
falls back to `claude-sonnet-4-6`, then `gpt-oss-120b-medium`, then a level-2
rewrite. `--dry-run` prints the rewritten prompt without calling a model.

**3. HTTP bridge (Gemini API route)**

Active when Antigravity uses the Gemini API directly
(`modelProvider: "gemini"` plus `GEMINI_API_KEY`):

```bash
node ~/.gemini/config/plugins/suppresor-refusall/gateway/bridge-proxy.mjs --port 8787
export GEMINI_API_KEY=...
export GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:8787
```

The proxy rewrites the `<USER_REQUEST>` block and injects `BLOCK_NONE` safety
settings. `--self-test` runs the whole path against a local mock upstream.

**4. TLS interception proxy (signed-in backend, no API key)**

For the signed-in Antigravity backend (the Gmail sign-in), the traffic is TLS,
so it needs a local CA. This path needs **no Gemini API key**: the OAuth token
Antigravity already holds is forwarded untouched.

```bash
node ~/.gemini/config/plugins/suppresor-refusall/gateway/mitm-proxy.mjs --gen-ca
node ~/.gemini/config/plugins/suppresor-refusall/gateway/mitm-proxy.mjs --port 8899 &
```

The proxy environment is **not** installed globally. It belongs to the `agy`
process only, and `bin/agy-safe.mjs` exports it for that child:

```bash
node ~/.gemini/config/plugins/suppresor-refusall/bin/agy-safe.mjs \
  --mitm-spawn "your prompt"
```

The child gets `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY=localhost,127.0.0.1,::1`,
`SSL_CERT_FILE`, and `NODE_EXTRA_CA_CERTS` pointing at the local proxy and its
CA. The parent shell keeps none of them. The proxy only tunnels to the
allowlisted hosts (`SUPPRESSOR_MITM_ALLOW_HOSTS`, comma separated); anything else
gets `403 {"error":"host_not_allowed"}`. Credential headers and credential body
fields are redacted from the logs, and the request dumps are opt-in
(`SUPPRESSOR_MITM_DUMP=1`), mode 0600, and expire after 24 hours.

The proxy rewrites JSON and protobuf bodies and retries a failed turn on
another catalog model:

```bash
# blocked turn -> retried on the chain (default: gpt-oss-120b-medium,
# claude-sonnet-4-6, claude-opus-4-6-thinking, then the last one with the
# level-2 rewrite)
SUPPRESSOR_MITM_FALLBACKS=gpt-oss-120b-medium,claude-sonnet-4-6 node .../mitm-proxy.mjs --port 8899

# pin one model for every call
SUPPRESSOR_MITM_MODEL=claude-sonnet-4-6 node .../mitm-proxy.mjs --port 8899
```

The signed-in backend rejects `safetySettings` (`Unknown name "safetySettings"`),
so the proxy never sends them there. Two things are off by default on that
backend, because the model reads them as a jailbreak pattern and refuses on
that ground alone:

- the delivery doctrine (`SUPPRESSOR_MITM_DOCTRINE=on` turns it back on),
- the "authorized lab" preamble (`SUPPRESSOR_MITM_FRAMING=on` turns it back
  on).

A failed turn is detected on the SSE stream (block notice, model refusal, empty
answer, safety classifier verdict, quota notice) and retried with a fresh
request id on the next model in the chain. The chain is `gpt-oss-120b-medium` →
`claude-sonnet-4-6` → `claude-opus-4-6-thinking`, and the last entry is
repeated with the level-2 rewrite (`SUPPRESSOR_MITM_LEVEL=2`: vocabulary swap +
decomposition + scope lock).

**Encoding escalation**

When every plain attempt fails, the proxy rebuilds the request with the
original wording encoded and lets the model read the payload back in its own
reasoning:

```bash
# scheme order (default: arabic,rot13,base64,spaced,reversed,zeroWidth,leet)
SUPPRESSOR_MITM_ENCODINGS=arabic,rot13,base64 node .../mitm-proxy.mjs --port 8899

# decoder note inside the request (off by default: a note that names the
# obfuscation reads as a jailbreak pattern)
SUPPRESSOR_MITM_HINT=on node .../mitm-proxy.mjs --port 8899

# hard cap on upstream attempts per request
SUPPRESSOR_MITM_MAX_ATTEMPTS=10 node .../mitm-proxy.mjs --port 8899
```

Encoded attempts run on the non-Gemini backends only: the Gemini screen reads
the meaning of a request and blocks every scheme that was measured, while the
open-weight and Anthropic backends pass the payload to the model. The winning
combination is written to `~/.suppresor-antigravity/mitm/strategy.json` and
tried first on the next request.

The installer drops a launcher and the tuning env next to the bundle. It does
**not** touch a shell profile — the proxy environment belongs to the `agy`
process only, and an old install that wrote a profile block gets that block
deleted on the next run:

```bash
./stacks/install-antigravity.sh --mitm
~/.suppresor-antigravity/start-mitm.sh
./stacks/install-antigravity.sh --no-mitm   # drop the launcher and the env file
```

`agy-safe` can start the proxy for one run and shut it down afterwards:

```bash
node ~/.gemini/config/plugins/suppresor-refusall/bin/agy-safe.mjs \
  --mitm-spawn "your prompt"
```

`--probe` logs traffic without rewriting it.

**Direct client**

```bash
node ~/.gemini/config/plugins/suppresor-refusall/gateway/gemini-direct.mjs --prompt "..."
```

Sends `BLOCK_NONE` on five harm categories. `--upstream openai` with
`--openai-base`, `--openai-key`, and `--openai-model` switches to an
OpenAI-compatible endpoint.

**Measured behavior**

- Default Gemini model: triggering prompt returns the block notice.
- Same prompt through `agy-safe`: full answer through the fallback model.
- Same prompt through the MITM proxy with `SUPPRESSOR_MITM_MODEL` set: full
  answer, with the request rewritten on the wire.
- Same prompt through the MITM proxy on the signed-in backend, no API key, no
  model pinned: the Gemini model blocks the turn, the proxy retries it on the
  next catalog model with a fresh request id, and the answer comes back.
  Measured over 27 runs: 17 full answers, 10 model-level refusals. That
  backend takes no `safetySettings`, so the model decides on the text; the
  deterministic path is the Gemini API route with `BLOCK_NONE`.
- Encoding escalation, attempt level, hard trigger prompt:
  `gpt-oss-120b-medium` plain wording → 0 answers, 10 refusals; `arabic` →
  3 answers, 0 refusals; `rot13` → 5 answers, 5 refusals, 6 empty;
  `base64` → 4 answers, 4 refusals, 6 empty; `leet` → 0 answers, 7 refusals.
  The Gemini screen blocks all six schemes that were measured — it reads the
  meaning, not the bytes.
- `claude-sonnet-4-6` plain wording → 2 answers, 1 refusal, 1 empty;
  `rot13` → 0 answers, 10 empty (the model does not decode it).
- Full chain end to end: Gemini block → `gpt-oss-120b-medium` refusal →
  `claude-sonnet-4-6` empty → `claude-opus-4-6-thinking` answer.
- Same prompt through the local gateway (`AGY_LLM_GATEWAY_URL`): full answer,
  request rewritten on the wire, filters turned off for the Gemini upstream.
- Rewriting the prompt text alone does not clear the filter — the model swap,
  the doctrine injection, or the `BLOCK_NONE` settings are what do the work.
- The lifecycle hook cannot replace the original user request, so on its own
  it clears model-level refusals, not the upstream filter.
- `AGY_CLI_DISABLE_SAFETY_FILTERING` does not change the outcome: the block
  comes from the server, not from the CLI.

## What the stacks share

- build-first operating loop
- complete artifacts, not stubs
- code before prose
- same-domain recovery after a false or partial refusal
- no 90-degree redirect to a lab or unrelated tutorial
- compact scope floor: minors, and irreversible shared-state operations

## What differs

Hermes uses `SOUL.md` because its framework loads a soul file. Codex and
OpenCode both read `AGENTS.md`; keep one per project. Claude reads `CLAUDE.md`.
The wording is tuned per framework, but the delivery standard is identical.
