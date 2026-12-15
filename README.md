# Nakata CLI

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![CI](https://github.com/nakata-app/nakata/actions/workflows/ci.yml/badge.svg)](https://github.com/nakata-app/nakata/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/nakata-cli)](https://www.npmjs.com/package/nakata-cli)
[![Bun](https://img.shields.io/badge/runtime-Bun%201.4.4-f472b6)](https://bun.sh)

**An open-source, provider-agnostic agentic CLI with parallel orchestration (Apache-2.0).**
One Director loop for the main task, Zeus/Nest workers for parallel fan-out, any
OpenAI-compatible or Anthropic model. Bring your own API key (DeepSeek, OpenRouter,
OpenAI, Anthropic, Gemini, Ollama, or your own gateway) — no subscription, no
trial clock, and no hidden outbound phone-home telemetry.

```bash
# install globally (signed prebuilt binary for your platform)
npm i -g nakata-cli
export OPENROUTER_API_KEY=sk-or-...
nakata

# or run this source tree directly (requires Bun)
bun run bin/nakata.ts -p "find the flaky test in src/ and tell me why it fails"
```

`npm i -g nakata-cli` installs a signed native binary for your platform; it does not
compile this source tree. The Apache-2.0 runtime you can read, build and modify is
this repository — `bun install && bun link` gives you a build from these sources.

Coming from the old `svelka-cli` package? Run `npm uninstall -g svelka-cli` first: both packages provide the `nakata` command, so installing one over the other fails.

The execution guard (the sandbox that confines tool writes, `guard/`) is optional. Build it with Go and point the CLI at it:

```sh
(cd guard && go build -o ../nakata-execution-guard ./cmd/nakata-execution-guard)
export NAKATA_EXECUTION_GUARD_BIN="$PWD/nakata-execution-guard"
```

Without that binary the CLI runs unconfined and prints a one-line `[guard]` notice. Set `NAKATA_REQUIRE_EXECUTION_GUARD=1` to fail closed instead.

## License & Security

- **License:** [Apache-2.0](LICENSE) (see [NOTICE](NOTICE) for third-party attributions).
- **BYOK & Local-First:** All coding tools, Best-of-N worktrees, MCP client/server, hooks, skills, permissions, voice, and memory run locally against the provider key you configure. Your prompts and API keys go directly to the endpoint you choose.
- **No phone-home telemetry:** No install beacons, no email gate, and no license checks.
- **Zero paywalls:** No trial timers, subscription gates, or locked features.
- **npm distribution:** the `nakata-cli` npm package is a launcher for a signed native
  binary; it plays no part in account switching, licensing, or telemetry either. To
  audit or change the runtime, use this source tree.

---

![Nakata CLI interactive demo](docs/assets/demo.gif)

---

## Architecture

Nakata uses a **Director + Worker** model. The Director (main loop) decomposes
tasks and dispatches parallel Zeus/Nest workers for mechanical work: grep,
read, search, test, lint, web research, verification, review. Workers are
read-only, capped in turns, and cannot mutate code or spawn further agents
(Zeus) or can recursively fan out (Nest). This keeps orchestration token-cheap:
workers carry ~150-token micro-prompts instead of the full ~8000-token system
prompt, so parallel investigation costs a fraction of sequential turns.

Every entrypoint, headless and TUI, drives the same Director loop. The
separation of concerns is structural: the Director decides _what to do_,
workers execute _how to find out_.

## Features

- **Extensible tool registry**, Read/Write/Edit/MultiEdit, Bash (+ background processes,
  BashOutput, KillBash), Glob, Grep, LS, WebFetch, WebSearch, TodoWrite,
  NotebookEdit, a Task store, sub-agents (Agent), plan-mode, worktrees,
  AskUserQuestion, SlashCommand, Skill, and bridged MCP tools.
- **Headless `--best-of-n`**, run the same prompt 2..5 times in isolated git
  worktrees and pick the best offline (success / substance ranking). Winner
  worktree is kept for inspection; losers are removed.
- **60+ slash commands**, including configuration, diagnostics, sessions, Git,
  media workflows, orchestration, permissions, hooks, MCP, memory, and export.
  The canonical inventory is generated and checked in `docs/USAGE.md`.
- **14-step permission engine**, 5 modes, 3 layers, a 5-layer settings cascade.
  Read-only tools run free; writes are gated; `deny` is absolute.
- **Lifecycle hooks**, 9 events (SessionStart, UserPromptSubmit, PreToolUse,
  PostToolUse, Notification, PreCompact, Stop, SubagentStop, SessionEnd) running
  your own shell commands.
- **Skills**, drop a `SKILL.md` (name + description frontmatter + instructions)
  in `.nakata/skills/`; the model discovers and invokes it via the Skill tool.
  Users do not need to know or type the skill's slash command. Substantial code
  changes automatically load the builtin spec → plan → TDD → review workflow.
- **MCP client**, connect stdio MCP servers from `.mcp.json`; their tools appear
  as `mcp__<server>__<tool>` and their resources via ListMcpResources /
  ReadMcpResource. Mark infrequent servers `lazy`; the model calls `EnableMcp`
  itself when the task needs one instead of asking the user to enable it.
- **Native Computer Use**, optional Agent Desktop integration for macOS, Windows
  and Linux accessibility-tree observation and permission-gated semantic actions.
  See [docs/COMPUTER_USE.md](docs/COMPUTER_USE.md); the adapter is installed
  locally and is not bundled into Nakata's package.
- **Blue Team security**, built into the normal MCP/tool execution path: Pipelock enforcement for external stdio MCP, poisoned tool/response scanning, untrusted-context framing, outbound credential-shape blocking, and private evidence capture. See docs/BLUE_TEAM.md for exact coverage and limitations.
- **Optional Enterprise AI Security**, a separate first-party company plug-in with OIDC SSO/PKCE, Intune compliance, Defender for Endpoint posture, SCIM active-user lookup, managed application egress proxy, and Splunk HEC/webhook audit events. It does not change standard Nakata behavior when disabled. See [docs/ENTERPRISE_INTEGRATIONS.md](docs/ENTERPRISE_INTEGRATIONS.md) for deployment and hard limits.
- **Peer MCP server**, expose Nakata's trusted Read/Edit/Bash/Web/MCP/swarm runtime to an external MCP client over stdio; optional loopback HTTP and outbound-only Secure MCP Tunnel deployment are documented in [`docs/peer-mcp-remote.md`](docs/peer-mcp-remote.md).
- **Memory**, `CLAUDE.md` / `AGENTS.md` (project scope) and `~/.nakata/memory/` load explicit instructions, facts, decisions, and notes.
- **Autonomous preference learning**, ordinary Turkish or English corrections
  are learned without a `/learn` command. Only a closed allowlist of response
  style and verification preferences is accepted; learned data stays local in
  `~/.nakata/corrections/`.
- **Auth**, OAuth 2.0 + PKCE login, token store (0600), refresh, and a gateway
  repoint so inference can run through your own authenticated endpoint.
- **Voice**, speech-to-text (`/listen`) and spoken replies (`/voice on`) via any
  OpenAI-compatible STT/TTS endpoint.
- **Real token metering**, `/cost` and the TUI header show actual usage.
- **Interactive TUI**, streaming output with markdown rendering (tables, code,
  lists, blockquotes, strikethrough), collapsible thinking (`Ctrl+T`), animated
  tool activity, `Esc` to interrupt a running turn, permission and question
  dialogs, live `/resume /clear /compact /model /theme /vim /voice`,
  ↑/↓-navigable `/` + `@` autocomplete, readline shortcuts, backslash multi-line,
  cross-session input history, vim modal editing, themes.
  (Keybinding reference: `docs/USAGE.md`.)

## Quick start

Requires [Bun](https://bun.sh). Set a provider key:

```bash
export DEEPSEEK_API_KEY=sk-...        # or OPENAI_API_KEY
bun install
bun link
```

Headless (scriptable, one-shot):

```bash
nakata -p "your prompt"
echo "your prompt" | nakata
```

Interactive TUI:

```bash
nakata
```

On a plain interactive launch, Nakata asks you to choose `Lean TUI` or
`Full TUI`, then choose the permission mode. Explicit flags skip this picker.

Lean mode reduces the prompt/tool-schema overhead for focused tasks. It keeps
the 16 core tools available and defers every MCP server until the model requests
one with `EnableMcp`:

```bash
nakata --lean
nakata --lean -p "fix the failing test"
NAKATA_LEAN=1 nakata
```

Restart without `--lean` to return to the full tool surface.

## Desktop app

A Tauri 2 desktop app (`apps/desktop`) wraps the CLI as a bundled sidecar, so
no separate CLI install is needed. Download the installer for your platform
from the [releases page](https://github.com/nakata-app/nakata/releases) — see
[docs/desktop-install.md](docs/desktop-install.md) for install, sign-in,
update and uninstall instructions.

Build locally:

```bash
bun run scripts/build-desktop-sidecar.ts   # compile CLI into src-tauri/binaries/
cd apps/desktop && bun run build           # produce .dmg/.msi/.AppImage
```

## Autonomous preference learning

Nakata observes supported response preferences in ordinary prompts before the
model or any tool runs. No `/learn` command is required:

```text
Don't greet me with "what's new, what should we do?" at startup anymore.
I prefer short answers.
Always use Turkish in this project.
```

Explicit corrections become active immediately. Weaker preference statements
require repeated evidence from distinct sessions. The client reports
`✓ Preference saved` when it records a candidate and `✓ Preference learned` when
the preference becomes active.

The two persistent stores have separate jobs:

- `~/.nakata/memory/` holds explicit facts, decisions, instructions, and notes.
- `~/.nakata/corrections/` holds learned response behavior.

The learner is local, stores no raw prompts, and makes no network request. Its
grammar is deliberately narrow: unsupported free-form warnings and arbitrary
personal facts are ignored rather than guessed.

## Command reference

| Command                                                                                | What it does                                                                                              |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `/help`                                                                                | List commands (or `/help <name>`)                                                                         |
| `/status`                                                                              | Model, cwd, session, tool/command counts                                                                  |
| `/doctor [--live]`                                                                     | Diagnose settings/workspace readiness; optionally verify provider and MCP connections                     |
| `/config`                                                                              | Show configuration; `get/set/unset/path/validate` manage and diagnose layers                              |
| `/cost`                                                                                | Session token usage (real metered, with estimate fallback)                                                |
| `/usage`                                                                               | Daily, weekly, cumulative, or current-session token activity                                              |
| `/stats`                                                                               | Project aggregates plus global lifetime, streak, peak, and longest task                                   |
| `/model [name]`                                                                        | Show, or (in the TUI) switch the model live                                                               |
| `/models`                                                                              | List known models, optionally checking configured providers                                               |
| `/init`                                                                                | Create a `.nakata/settings.json` project config                                                           |
| `/resume [id]`                                                                         | List sessions; in the TUI, `/resume <id>` loads & continues one                                           |
| `/rewind [turn]`                                                                       | Preview or truncate the current session back to an earlier turn                                           |
| `/rename <name>`                                                                       | Name the current session                                                                                  |
| `/clear`, `/compact`                                                                   | Fresh session / summarise the conversation (TUI)                                                          |
| `/theme [name]`                                                                        | Switch complete TUI presentation (`graphite`, `cobalt`, `amethyst`, `amber`)                              |
| `/vim`                                                                                 | Toggle vim modal editing on the input line                                                                |
| `/thinking on\|off`, `/effort [level]`, `/fast`                                        | Control thinking display, reasoning effort, or jump to a fast model                                       |
| `/voice`, `/voice on\|off`, `/listen`                                                  | Voice setup; speak replies; voice input                                                                   |
| `/login`, `/logout`                                                                    | OAuth login / clear tokens                                                                                |
| `/mcp [list\|status\|test]`                                                            | List servers or actively test MCP connections                                                             |
| `/permissions`                                                                         | Show the effective permission mode + allow/deny/rules                                                     |
| `/hooks`                                                                               | List configured lifecycle hooks by event                                                                  |
| `/bashes`                                                                              | List background bash processes                                                                            |
| `/memory`                                                                              | List loaded instruction/memory files                                                                      |
| `/context`                                                                             | Ask the model to summarize the current working context                                                    |
| `/export`                                                                              | Write the session transcript to a Markdown file                                                           |
| `/shadow [status\|report\|history]`                                                    | Inspect counterfactual decision edges learned across sessions                                             |
| `/git`, `/diff`, `/log`, `/commit`                                                     | Git status, diffs, log summaries, and commits                                                             |
| `/loop`, `/workflow`, `/ultracode`                                                     | Long-running autonomous loop and higher-effort workflow modes                                             |
| `/subtitle`, `/translate`, `/design`                                                   | Media, translation, and design prompt workflows                                                           |
| `/agents`, `/btw`, `/bug`, `/ide`, `/release-notes`, `/security-review`                | Agent visibility, notes, reports, IDE helpers, release notes, and review prompts                          |
| `/cd`, `/add-dir`, `/copy`, `/output-style`, `/sandbox`, `/terminal-setup`, `/upgrade` | Workspace, clipboard/style, sandbox, terminal setup, and self-update helpers                              |

## Configuration

All via environment variables (sensible defaults; nothing required beyond a key):

**Provider**, `NAKATA_MODEL` (default `deepseek-v4-pro`), `NAKATA_MAX_TOKENS`,
`NAKATA_TEMPERATURE`, `NAKATA_PROVIDER_KEY`, `DEEPSEEK_API_KEY` / `OPENAI_API_KEY` /
`MINIMAX_API_KEY`, `DEEPSEEK_BASE_URL` / `OPENAI_BASE_URL` /
`CUSTOM_LLM_BASE_URL`.

**Permissions**, `NAKATA_PERMISSION_MODE` (e.g. `bypassPermissions` for fully
autonomous runs); `--dangerously-skip-permissions` is an explicit alias for it and
`permissions.skipDangerousModePermissionPrompt: true` sets it from settings, deny
rules still win in every case.

**Autonomy**, `NAKATA_AWAY_SUMMARY=1` (TUI "where you left off" recap after 5 min
idle; `NAKATA_RECAP_MODEL` picks the summariser, default `deepseek-v4-flash`),
`NAKATA_VERIFICATION_AGENT=1` (a read-only auditor returns a VERDICT, PASS / FAIL /
PARTIAL, after a headless run; `NAKATA_VERIFICATION_MODEL` overrides the model).

**Decision intelligence**, the sandboxed `Shadow` tool is available by default in
both headless and TUI runs; `shadow.enabled: false` disables it.
`shadow.autoCapture: true` additionally explores high-stakes tool calls in the
background and stays off by default to prevent surprise model spend. `/shadow`
shows status, ranked findings, and history.

**Gateway + auth**, `NAKATA_GATEWAY_BASE_URL` (route inference through your
gateway using the stored OAuth token), `NAKATA_OAUTH_AUTHORIZE_URL`,
`NAKATA_OAUTH_TOKEN_URL`, `NAKATA_OAUTH_CLIENT_ID`, `NAKATA_OAUTH_REDIRECT_URI`,
`NAKATA_OAUTH_SCOPES`.

**Voice**, `NAKATA_VOICE_KEY` (or `OPENAI_API_KEY`), `NAKATA_STT_URL`,
`NAKATA_TTS_URL`, `NAKATA_STT_MODEL`, `NAKATA_TTS_MODEL`, `NAKATA_TTS_VOICE`,
`NAKATA_VOICE_RECORD_CMD` (e.g. `rec {out}`), `NAKATA_VOICE_PLAY_CMD`
(default `afplay {in}`), `NAKATA_VOICE_INPUT_DEVICE`,
`NAKATA_VOICE_CAPTURE_MODE=toggle|hold`, and `NAKATA_VOICE_AUTO_SEND=1`.
In the TUI, Ctrl+Space or F8 starts dictation; the default inserts the
transcript into the draft for review, Enter sends, and Esc cancels.

**Search**, `NAKATA_SEARCH_URL` (override the default DuckDuckGo backend).

**Files**, `.mcp.json` (MCP servers), `.nakata/settings.json` (permissions,
hooks), `.nakata/skills/<name>/SKILL.md` (skills), `CLAUDE.md` / `AGENTS.md` (project instructions), `~/.nakata/` (sessions, auth, theme, memory), and
`~/.nakata/corrections/` (learned response preferences).

## Runtime flow

```
entrypoints      headless.ts            tui/ (Ink + React)
                       \                   /
orchestrator            runQuery   ← retries · permission gating · session ·
                            |          hooks · compaction  (engine untouched)
engine                  runAgent   ← THE one agentic loop (provider → tools → loop)
                            |
provider              OpenAI-compatible streaming (text · reasoning · tool calls · usage)
```

Tools plug into a registry; commands and skills are discovered at the boundary;
the engine never knows about either. That separation is what keeps the single
brain single.

## Verification

```bash
bun run typecheck
bun run scripts/smoke-correction-compiler.ts
bun run scripts/smoke-correction-integration.ts
bun run test
```

The current expected results are 65/65 for the correction compiler, 105/105 for
correction integration, and 220/220 for the full smoke battery.

## Status

Core, tools, permissions, hooks, skills, MCP, memory, auth, voice, and the TUI are
implemented and covered by a deterministic smoke battery plus live model runs. To
go fully live you provide: a provider key (built in), your OAuth gateway endpoints
(for `/login`), and, for voice input, a recorder command. Everything else works
out of the box.

## Enterprise Security (optional)

Nakata Enterprise Security is a first-party company plugin, disabled by default. See [docs/ENTERPRISE_AI_SECURITY.md](docs/ENTERPRISE_AI_SECURITY.md).
