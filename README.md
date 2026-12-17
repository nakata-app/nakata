# Nakata CLI

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![CI](https://github.com/nakata-app/nakata/actions/workflows/ci.yml/badge.svg)](https://github.com/nakata-app/nakata/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/nakata-cli)](https://www.npmjs.com/package/nakata-cli)
[![Bun](https://img.shields.io/badge/runtime-Bun%201.4.4-f472b6)](https://bun.sh)

**An open-source, provider-agnostic coding agent built for speed and multi-agent scale (Apache-2.0).**
One Director loop, ~150-token parallel Zeus/Nest workers, `--best-of-n` isolated git worktrees, and Wire agent messaging. Bring your own API key (OpenRouter, DeepSeek, OpenAI, Anthropic, Gemini, Ollama, or your own gateway) — zero subscription, zero lock-in, and no phone-home telemetry.

## Install

```bash
# macOS & Linux (standalone native binary, SHA-256 verified)
curl -fsSL https://raw.githubusercontent.com/nakata-app/nakata/main/install.sh | sh

# Homebrew (macOS & Linux)
brew install nakata-app/tap/nakata

# npm (macOS, Linux, Windows)
npm i -g nakata-cli
```

Run from source (requires [Bun](https://bun.sh)):

```bash
bun install
bun run bin/nakata.ts -p "find the flaky test in src/ and tell me why it fails"
```

---

![Nakata CLI interactive demo](docs/assets/demo.gif)

---

## Why Nakata?

Single-loop coding CLIs keep one giant prompt growing across every search and file read. Nakata separates **planning** from **mechanical exploration** and ships as a single native binary:

| Metric (`Harbor 0.27.0`, `deepseek-v4.1-flash`) | Nakata | OpenCode (`OpenCodeReaped`) |
| --- | ---: | ---: |
| **Container setup time** | **31.1s** (~25x faster) | 769.9s |
| **Avg task execution (3 shared wins)** | **~170s** (~2.7x faster) | 453.0s |
| **5-task benchmark pass rate** | **4 / 5 (80.0%)** | 4 / 5 (80.0%) |

*Passed `cancel-async-tasks` 6/6 where OpenCode failed 5/6. Full adapters, ELF hashes, ATIF-v1.8 trajectories, and caveats are published in [`nakata-app/nakata-bench`](https://github.com/nakata-app/nakata-bench).*

### Architecture

Nakata uses a **Director + Worker** model. The Director (main loop) decomposes tasks and dispatches parallel Zeus/Nest workers for grep, read, search, test, lint, web research, verification, and review. Zeus workers are read-only, capped in turns, and cannot mutate code or spawn further agents; Nest workers can fan out recursively. Because workers carry **~150-token micro-prompts** instead of the full ~8000-token system prompt, parallel codebase investigation costs a fraction of sequential turns.

```text
entrypoints      headless.ts            tui2 / tui3 (Ink + React)
                       \                   /
orchestrator            runQuery   <- retries, permission gating, session,
                            |         hooks, compaction (engine untouched)
engine                  runAgent   <- THE one agentic loop (provider -> tools -> loop)
                            |
provider              OpenAI-compatible / Anthropic streaming (text, reasoning, tools, usage)
```

## Quick start

Set a provider key (or sign in interactively via `/login`):

```bash
export OPENROUTER_API_KEY=sk-or-...   # or DEEPSEEK_API_KEY / OPENAI_API_KEY / ANTHROPIC_API_KEY
nakata
```

Local models via [Ollama](https://ollama.com) need no key. Point Nakata at the daemon (the root URL is normalized to `/v1`) and pick a model you have pulled:

```bash
export OLLAMA_BASE_URL=http://localhost:11434
nakata --model ollama/qwen2.5-coder:7b   # any `ollama list` model, prefixed with ollama/
```

Headless (scriptable, one-shot):

```bash
nakata -p "your prompt"
echo "your prompt" | nakata
nakata --best-of-n 3 -p "fix the auth race and prove with tests"
```

Lean mode keeps the 16 core tools loaded and defers every MCP server until requested via `EnableMcp`:

```bash
nakata --lean
nakata --lean -p "fix the failing test"
```

Coming from the old `svelka-cli` package? Run `npm uninstall -g svelka-cli` first since both packages provide the `nakata` command.

## Features

- **Parallel `--best-of-n` worktrees**, run a prompt 2..5 times in isolated git worktrees, rank by verification success, keep the winner, and clean up losers automatically.
- **Extensible tool registry**, `Read`/`Write`/`Edit`/`MultiEdit`, `Bash` (optional `cwd`, background jobs), `Glob`, `Grep`, `LS`, `WebFetch`, `WebSearch`, `TodoWrite`, `NotebookEdit`, `Agent`, plan mode, worktrees, `SlashCommand`, `Skill`, and lazy/eager MCP tools.
- **60+ slash commands**, interactive `/recap`, `/resume`, `/compact`, `/model`, `/theme`, `/cost`, `/usage`, `/stats`, `/doctor`, `/commit`, `/loop`, `/workflow`, `/ultracode`, and more. Full generated inventory: [`docs/USAGE.md`](docs/USAGE.md).
- **14-step permission engine & execution sandbox**, 5 modes, 5-layer settings cascade (`deny` always wins), plus an optional Go execution guard (`guard/`) and outbound credential-shape blocking. See [`docs/BLUE_TEAM.md`](docs/BLUE_TEAM.md).
- **Lifecycle hooks**, 9 shell-hook events (`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Notification`, `PreCompact`, `Stop`, `SubagentStop`, `SessionEnd`).
- **Skills & MCP**, drop `.nakata/skills/<name>/SKILL.md` for auto-discovered workflows; configure `.mcp.json` stdio/HTTP MCP servers or expose Nakata itself as a Peer MCP server ([`docs/peer-mcp-remote.md`](docs/peer-mcp-remote.md)).
- **Memory & local preference learning**, reads `CLAUDE.md` / `AGENTS.md` plus `~/.nakata/memory/`, and learns explicit response preferences locally in `~/.nakata/corrections/`.
- **Voice, OAuth & Gateway**, `/listen` and `/voice` via any OpenAI-compatible STT/TTS endpoint; OAuth 2.0 + PKCE `/login` and custom gateway routing; real `/cost` token metering.
- **Interactive TUI**, streaming Markdown rendering, collapsible thinking (`Ctrl+T`), permission & question prompts, `/` + `@` autocomplete, vim modal editing, and 4 built-in themes.

## Desktop app

A Tauri 2 desktop app (`apps/desktop`) bundles the CLI as a native sidecar:

```bash
brew tap nakata-app/tap
brew trust nakata-app/tap
brew install --cask nakata
```

Or download installers from [Releases](https://github.com/nakata-app/nakata/releases) and [`nakata-app/nakata-releases`](https://github.com/nakata-app/nakata-releases) — see [`docs/desktop-install.md`](docs/desktop-install.md).

Build locally:

```bash
bun run scripts/build-desktop-sidecar.ts
cd apps/desktop && bun run build
```

## Security, Guard & Privacy

- **License:** [Apache-2.0](LICENSE) (see [NOTICE](NOTICE) for third-party attributions).
- **BYOK & Local-First:** Prompts and API keys go directly to the provider endpoint you choose; zero hidden phone-home telemetry, trial timers, or paywalls.
- **Optional Execution Guard (`guard/`):** Confines tool writes when built with Go and pointed via `NAKATA_EXECUTION_GUARD_BIN`:
  ```sh
  (cd guard && go build -o ../nakata-execution-guard ./cmd/nakata-execution-guard)
  export NAKATA_EXECUTION_GUARD_BIN="$PWD/nakata-execution-guard"
  ```
  Set `NAKATA_REQUIRE_EXECUTION_GUARD=1` to fail closed if missing.
- **Optional Enterprise AI Security:** Disabled by default ([`docs/ENTERPRISE_AI_SECURITY.md`](docs/ENTERPRISE_AI_SECURITY.md)).

## Command reference

| Command | What it does |
| --- | --- |
| `/help` | List commands (or `/help <name>`) |
| `/status`, `/doctor [--live]` | Model, cwd, session counts, and provider/MCP diagnostics |
| `/cost` | Session token usage (real metered, with estimate fallback) |
| `/usage` | Daily, weekly, cumulative, or current-session token activity |
| `/stats` | Project aggregates plus global lifetime, streak, and peak stats |
| `/model [name]`, `/models` | Switch model live or list configured models |
| `/recap`, `/resume [id]`, `/compact` | Detailed session recap chooser, resume sessions, or compact history |
| `/commit`, `/git`, `/diff` | Git status, diffs, and commit helpers |
| `/loop`, `/workflow`, `/ultracode` | Long-running autonomous loop and multi-step workflow modes |

Full 60+ command reference: [`docs/USAGE.md`](docs/USAGE.md).

## Configuration

All settings work via `.nakata/settings.json` or environment variables:

- **Provider:** `NAKATA_MODEL`, `NAKATA_MAX_TOKENS`, `NAKATA_TEMPERATURE`, `NAKATA_PROVIDER_KEY`, `OPENROUTER_API_KEY`, `DEEPSEEK_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `DEEPSEEK_BASE_URL`, `OPENAI_BASE_URL`, `CUSTOM_LLM_BASE_URL`, `OLLAMA_BASE_URL`.
- **Permissions:** `NAKATA_PERMISSION_MODE` (e.g. `bypassPermissions` / `--dangerously-skip-permissions`).
- **Autonomy:** `NAKATA_AWAY_SUMMARY=1` (`NAKATA_RECAP_MODEL`), `NAKATA_VERIFICATION_AGENT=1` (`NAKATA_VERIFICATION_MODEL`).
- **Gateway & Auth:** `NAKATA_GATEWAY_BASE_URL`, `NAKATA_OAUTH_AUTHORIZE_URL`, `NAKATA_OAUTH_TOKEN_URL`, `NAKATA_OAUTH_CLIENT_ID`, `NAKATA_OAUTH_REDIRECT_URI`, `NAKATA_OAUTH_SCOPES`.
- **Voice:** `NAKATA_VOICE_KEY`, `NAKATA_STT_URL`, `NAKATA_TTS_URL`, `NAKATA_STT_MODEL`, `NAKATA_TTS_MODEL`, `NAKATA_TTS_VOICE`, `NAKATA_VOICE_RECORD_CMD`, `NAKATA_VOICE_PLAY_CMD`.

## Verification

```bash
bun run typecheck
bun run lint
bun run test
```
