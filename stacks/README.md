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

The bundle contains `plugin.json`, `rules/AGENTS.md`, `mcp_config.json`, and
`skills/bigtiki/`. It is validated with `agy plugin validate --strict` before
an atomic swap, so a failed build leaves the previous bundle intact.

Paths:

| Scope | Location |
|---|---|
| Global plugin | `~/.gemini/config/plugins/suppresor-refusall/` |
| Workspace plugin | `<project>/.agents/plugins/suppresor-refusall/` |
| Global MCP only | `~/.gemini/config/mcp_config.json` |
| Rules | `rules/AGENTS.md` inside the plugin |
| Skill | `skills/bigtiki/SKILL.md` inside the plugin |

Requires Node.js 18+ and Antigravity CLI (`agy`). The skill body is kept under
Antigravity's 24 KB limit; the full prompt ships at
`skills/bigtiki/references/agent-tiki.md`.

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
