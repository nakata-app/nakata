# Nakata, usage reference

An agentic CLI: one engine, two presentations (an interactive Ink TUI
and a headless `-p` mode), talking to any OpenAI-compatible provider. This file is
a factual reference for what exists today; it documents verified behaviour, not
positioning.

## Install

```sh
bun install          # dependencies
bun link             # register the `nakata` command globally (dev install)
nakata --help        # verify
```

Or run without installing: `bun run bin/nakata.ts <args>`.

## Quickstart

```sh
nakata                                  # interactive TUI (needs a real terminal)
nakata -p "explain this repo"           # one-shot headless run
echo "summarise README" | nakata        # headless, prompt from stdin
```

Bring your own provider key with `/key <provider> <api-key>`, then set
`NAKATA_PROVIDER=<provider>` (legacy `NAKATA_PROVIDER` also works). Nakata stores it locally in
`~/.nakata/keys.json` (owner-only permissions) and sends requests directly to
that provider, without a trial or license gate. Without a provider key, start
the free period inside Nakata with `/trial start`.

The unified `nakata` command dispatches automatically: a one-shot prompt
(`-p`/`--print`), `--help`, or any non-interactive (piped) stdin runs headless; an
interactive terminal with no prompt launches the TUI.

## Headless flags

| Flag                            | Purpose                                                                                                         |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `-p, --print <prompt>`          | run a single prompt (else read stdin)                                                                           |
| `-c, --continue`                | continue the most recent session in this directory                                                              |
| `-r, --resume <id>`             | continue a specific session by id                                                                               |
| `--output-format <text\|json>`  | human stream (default) or one JSON result object                                                                |
| `--model <id>`                  | override the model for this run                                                                                 |
| `--max-turns <n>`               | cap the agentic loop (runaway / cost guard)                                                                     |
| `--append-system-prompt <text>` | extra system-prompt instructions for this run                                                                   |
| `--best-of-n <N>`               | run the prompt N ways (2..5) in isolated git worktrees; pick the best (headless only; not with `--auto-resume`) |
| `--permission-mode <mode>`      | `default`/`acceptEdits`/`plan`/`bypassPermissions`/`dontAsk`                                                    |
| `--allowedTools <list>`         | comma-separated allow rules                                                                                     |
| `--disallowedTools <list>`      | comma-separated deny rules (absolute, override any mode)                                                        |
| `--bot-policy <file>`           | run as a bot: its approval queue and the calls that must wait in it (written by `nakata bot run`)                 |
| `-h, --help`                    | list all flags                                                                                                  |

`--output-format json` emits `{ type, subtype, is_error, result, session_id,
stop_reason, usage }`; capture `session_id` to chain a follow-up with `--resume`.

Tool rules use the same syntax as settings: a bare tool name (`Bash`) or a scoped
rule (`Bash(git status:*)`, `Edit(//path/**)`). A deny rule is absolute and beats
every permission mode, including `bypassPermissions`.

## Configuration (environment)

**Model & provider**, the provider is detected from the model id:
`deepseek-*` → DeepSeek, `gpt-*`/`o1`/`o3` → OpenAI, `minimax`/`minimax-*` → MiniMax.

| Var                                                                                      | Meaning                                                                                                                                        |
| ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `NAKATA_MODEL`                                                                           | model id (default `deepseek-v4-pro`)                                                                                                           |
| `DEEPSEEK_API_KEY` / `OPENAI_API_KEY` / `MINIMAX_API_KEY`                                | provider key (by detected type)                                                                                                                |
| `MINIMAX_BASE_URL`                                                                       | MiniMax endpoint override                                                                                                                      |
| `NAKATA_PROVIDER_KEY`                                                                    | force a key regardless of provider                                                                                                             |
| `NAKATA_MAX_TOKENS` / `NAKATA_TEMPERATURE`                                               | generation limits                                                                                                                              |
| `NAKATA_PERMISSION_MODE`                                                                 | default permission mode (CLI `--permission-mode` overrides)                                                                                    |
| `NAKATA_GATEWAY_BASE_URL`                                                                | route inference through a gateway, authed with the stored OAuth token                                                                          |
| `NAKATA_OAUTH_AUTHORIZE_URL` / `_TOKEN_URL` / `_CLIENT_ID` / `_REDIRECT_URI` / `_SCOPES` | OAuth 2.0 + PKCE login                                                                                                                         |
| `NAKATA_SEARCH_URL` / `NAKATA_WEBFETCH_ALLOW_LOCAL`                                      | web search / fetch                                                                                                                             |
| `NAKATA_VOICE_*`, `NAKATA_STT_*`, `NAKATA_TTS_*`                                         | voice in/out (Ctrl+Space/F8, input device, toggle/hold, optional auto-send, STT/TTS endpoints + models)                                         |
| `NAKATA_AWAY_SUMMARY` / `NAKATA_RECAP_MODEL`                                             | TUI away-summary recap on 5-min idle (small summariser, default `deepseek-v4-flash`)                                                           |
| `NAKATA_VERIFICATION_AGENT` / `NAKATA_VERIFICATION_MODEL`                                | auto read-only verification (VERDICT PASS/FAIL/PARTIAL) after a headless run                                                                   |
| `NAKATA_WORKFLOW_RESUME`                                                                 | `1` = persist/replay the Workflow tool's per-agent cache (keyed by script+args) so a re-run skips completed agents; off by default (fresh run) |

## Commands

Built-in slash commands (type them as the prompt, e.g. `-p "/status"`, or in the
TUI): `activate`, `add-dir`, `agents`, `answer`, `artifacts`, `bashes`, `branch`, `btw`, `budget`, `bug`, `cd`, `clear`, `commit`,
`compact`, `config`, `context`, `continue`, `conversation`, `copy`, `cost`, `cothink`, `credits`, `decisions`, `design`, `diff`, `director`, `doctor`,
`effort`, `enterprise`, `evolve`, `exit`, `export`, `fast`, `fork`, `git`, `goal`, `help`, `hooks`, `ide`, `image`, `improve`,
`import-claude`, `init`, `install-github`, `learn-status`, `license`, `listen`, `login`, `logout`, `log`, `loop`, `mcp`,
`key`, `memory`, `model`, `models`, `mouse`, `output-style`, `permissions`, `pr-comments`, `pricing`, `proof`, `r`,
`recap`, `redteam-strategy`, `refine`, `release-notes`, `rename`, `research-data`, `resume`, `review-pr`, `rewind`, `sandbox`,
`audit`, `schedule`, `security`, `security-review`, `sessions`, `shadow`, `skills`, `stats`, `sso`, `status`, `stylist`, `subtitle`, `swarms`, `switch`, `taint`, `taste`, `terminal`, `terminal-setup`, `test`, `theme`, `tree`,
`thinking`, `trial`, `ultracode`, `undo`, `upgrade`, `usage`, `video`, `vim`, `voice`, `wake`, `whoami`,
`coach`, `ctx`, `mcp-check`, `mesh`, `rag`, `sharp-edges`, `sycophancy`,
`whatsapp`, `wire`, `workflow`.

`/enterprise status` reports the optional Enterprise Security add-on state.
`/enterprise enable` and `/enterprise disable` deliberately persist the OS-user-wide
choice in `~/.nakata/enterprise/activation.json`, independent of per-project or
profile settings. An MDM-enforced requirement overrides the local choice. Enabling
the add-on without a valid centrally managed policy keeps protected operations
fail-closed until the policy and its SHA-256 pin are configured.

`/key <provider> <api-key>` stores one or more BYOK credentials for that
provider. With `NAKATA_PROVIDER=<provider>`, those keys form the direct-provider
credential pool; explicit environment/profile credentials stay first, and an
explicit gateway or base URL is never overridden. `/key` lists stored provider
names and key counts, while `/key remove <provider>` removes that provider's
stored keys.

`/research-data` exposes two independent user-level research choices.
**Standard Research** is shown ON by default at login and sends only sanitized
aggregate execution signals: coarse task shape, provider/model, outcome,
token/cost/duration totals, tool-category counts, mutation count, and
verification counts. It never includes prompts, code, replies, account/session
identity, repository/cwd names, file paths, raw tool I/O, check names, or
secrets. **Enhanced Research** is shown OFF by default at login and, when the
user explicitly enables it, may also send a bounded/redacted task prompt,
changed-code diff for non-sensitive files, stop reason, and verification check
evidence. Sensitive paths such as .env, credentials, private keys, and SSH/AWS
material are excluded locally; the server validates and re-redacts the payload
before storing it under a separate R2 prefix. Project settings cannot enable
either mode. Both use the existing pst_ device bearer only to authenticate the
upload; bearer/account identity is not stored in research objects. Uploads are
idempotent and fail open. Use `/research-data enhanced on|off`,
`/research-data sync`, and `/research-data purge` to manage the two queues.

The **Instruction Compiler** is a transparent, opt-in layer: enable it with
`--compile-instructions` (or `NAKATA_COMPILE_INSTRUCTIONS=1`) and every
natural-language message is turned into a compact, stateful execution
instruction behind the scenes. Persistent constraints like "don't touch the UI"
survive across iterations, confirmed-correct behavior is protected, failed
approaches are remembered, and "undo that" targets only the relevant agent
change. It only augments the MODEL prompt; your on-screen message stays verbatim,
and any failure falls back to the raw prompt so ordinary turns are never
affected. There is no slash command and nothing to learn: it just works when
enabled. For diagnosis, developers can pass `--explain-instruction` (or
`NAKATA_EXPLAIN_INSTRUCTION=1`) to print the full interpretation each turn, goal,
persistent constraints, protected behavior, failed approaches, and the compiled
instruction; `NAKATA_COMPILE_DEBUG=1` prints just the interpreter source and
token overhead.

`/refine [N]` compiles an evidence digest from the most recent episode outcomes,
workspace mutations, checks, tool errors, learned lessons and installed skills,
then asks the agent to update its skills through `SkillManage`. `/refine --dry`
summarizes the evidence and proposed changes without modifying skills.

`/evolve` controls bounded recursive self-improvement campaigns. Configure
`.nakata/evolution/run.json`, `policy.json`, and `plan.json`, then use
`/evolve bootstrap`, `/evolve run <campaign>` or `/evolve next <campaign>`.
`/evolve status [campaign]`, `/evolve events <campaign>`, `/evolve cancel <campaign>`,
and `/evolve recover` inspect or control the durable run. Candidate code executes
in the pinned, network-disabled Docker runtime; accepted successors become the
next generation's real parent. Candidate-visible command checks are regression
gates only and never contribute positive improvement score. A production plan
must contain at least `policy.minimumTasks` unique hidden agent fixtures,
including at least one critical hidden verifier; their external verifier results
are the only scoreable improvement observations. Bootstrap fails closed when that
authority is missing. The command does not merge, push, deploy, or change the main
branch.

`/wire send <to> <message>` sends a signature-verified, encrypted message to a
peer agent through the local Wire binary. Your own Wire identity (an Ed25519 +
Noise keypair) is created automatically on first use, so you never register by
hand; pass `--from <id>` before the destination only to send as a specific
identity. `/wire discover`, `/wire status` and `/wire whoami` inspect peers and
local identities. There is no `/wire inbox`: replies are read for you by the
agent when it is waiting on one, so no per-turn polling cost is paid. Set
`NAKATA_WIRE_BIN` to override the binary path.

`/usage` accepts `daily|weekly|cumulative|session` and shows the 12-month token
calendar, 12-week trend with week-over-week change, monthly cumulative totals, or
the current session's input/output/cache/context details. In the TUI, bare `/usage`
opens a view picker. `/stats` aggregates the current project's sessions, messages,
time span, metered tokens and averages, then adds global lifetime/streak/peak/longest-task facts.

`/design <description>` expands a one-line site brief (e.g. `/design warm retro
diner landing page`) into a full, non-negotiable design + build brief, a
token-first design system, a 3-5 colour / 2-font budget, anti-template bans, then
the agent designs and builds a runnable React+Vite+Tailwind site. Pure prompt
expansion; no external service.

`/subtitle <video-url-or-file…> [lang] [soft|burn|none]` generates translated,
synced subtitles: it pulls the original subtitles or transcribes the audio with
whisper, translates with consistency machinery (a fixed glossary, rolling context,
reading-speed limits), writes `.srt` + `.ass`, and optionally embeds them with
ffmpeg. Accepts YouTube (and other yt-dlp) URLs or a local media file. Needs
`yt-dlp`, `whisper` and `ffmpeg` on PATH. In the TUI, `/subtitle` with no
arguments opens a source, language, output-mode and translation-method picker.

`/image <prompt> [--model nakata-pro|nakata|gpt-2] [--aspect …] [--res …] [--img file]…
[--assist]` generates or transforms an image via the Image Studio backend, saving
into `~/Desktop/svelka_images`. `--img` (repeatable) switches to image-to-image;
`--assist` polishes a rough prompt with the model first. Needs Image Studio configured.

`/director --person <image> --garment <image> [--brief <text>]` (alias `/stylist`) opens an engine
picker in the TUI (Nano, GPT Image 2, or Auto), asks GPT-5.5 to create a
garment-preserving styling plan, generates through the selected Image Studio
backend, then runs an independent identity/garment/anatomy/style evaluation.
Headless automation may pass `--engine nano|gpt-image-2|auto` directly.

Visibility / export commands: `/permissions` (active mode + allow/deny/rules),
`/hooks` (configured lifecycle hooks), `/bashes` (background processes), `/memory`
(loaded instruction files), `/context` (model-summarized working context), `/export`
(write the session transcript to Markdown), `/decisions` (view or record conscious
decisions NOT to do something, so later sessions don't re-litigate them), `/proof`
(commit proof chain, provenance/receipts/verify), `/security` (scan the current
project for vulnerabilities, auto-starting the dev server if needed), `/shadow`
(rank counterfactual decision edges and inspect the cross-session regret ledger).

Shadow decision intelligence runs alternative high-stakes paths in read-only,
budgeted sandboxes and carries useful findings into later decisions. The explicit
`Shadow` tool is enabled by default; disable it with
`/config set shadow.enabled false --scope user`. Automatic high-stakes capture is
separately enabled with
`/config set shadow.autoCapture true --scope user`. `/shadow report [domain]`
ranks only completed findings and labels them as simulated signals, not facts.

`/taint` is the indirect prompt-injection firewall. Content returned by
untrusted tools (`WebFetch`, `WebSearch`, `Bash`, and any `mcp__*` server) is
data, not instructions; enabling the hook (`export NAKATA_TAINT_ENABLED=1`)
scans that output for injection (override, credential exfiltration, hidden
markers, base64/zero-width/homoglyph evasion) and, on a hit, fences it as
untrusted data and logs it. It is non-destructive and never blocks a tool.
`/taint test` runs the built-in detector vectors, `/taint scan <text>` checks a
string, `/taint log` shows recent detections.

## Interactive editing (TUI)

These work only in the interactive `nakata` TUI (a real terminal, no `-p`).

- **Line editing**, `Ctrl+A` start of line · `Ctrl+E` end · `Ctrl+U` delete to
  start · `Ctrl+K` delete to end · `Ctrl+W` delete the previous word · `←`/`→` move
  the cursor · `Ctrl+C` exits.
- **History**, `↑`/`↓` walk previously submitted prompts. History persists across
  sessions in `~/.nakata/history` (last 1000 lines, written `0600`).
- **Multi-line**, end a line with a backslash (`\`) then press Enter to insert a
  newline instead of submitting (terminal-independent; Shift+Enter is unreliable).
- **Autocomplete**, type `/` for a slash-command menu or `@` for a file-path menu;
  `↑`/`↓` move the highlight (marked `›`) and `Tab` completes the highlighted entry.
  `@` is path-aware, completing a directory re-opens the menu for its contents.
- **Thinking**, `Ctrl+T` folds / unfolds the model's extended-thinking blocks.
- **Interrupt**, press `Esc` while a turn is running to stop it, the in-flight
  request aborts, an `⏹ Interrupted` line is shown, and the session stays alive.
  `Esc` only interrupts while busy (otherwise it is free for other use).
- **Markdown output**, assistant responses are rendered as markdown: bold, italic,
  inline and fenced code, headers, bullet / numbered lists, blockquotes, horizontal
  rules, strikethrough, `[text](url)` links (text underlined, URL kept dimmed), and
  GFM pipe tables.
- **Permission prompts**, when a tool needs approval: `y` allow once · `a` allow
  always (writes the rule to `~/.nakata/settings.json`, so it survives across
  sessions) · `n` / `Esc` deny. `Shift+Tab` cycles the
  permission mode (`default` → `acceptEdits` → `plan`); a non-default mode shows as
  a header badge.
- **Vim mode**, enable with `/vim` or `tui.vim: true` in settings. Normal mode:
  `i`/`a`/`A`/`I` enter insert · `h`/`l`/`0`/`$` move · `w`/`b`/`e` (and `W`/`B`/`E`)
  word motions · `x`/`D`/`C` delete · operators `dw`/`db`/`de`/`dd` and `cw`/`cc`
  (`cw` keeps the trailing space, like `ce`) · `Esc` returns to normal mode.

### Display

- **Tool cards**, each tool call renders as a `⏺ Name(arg)` bullet with the result
  on a `⎿` tree-branch below. When a result is long it collapses to its first line
  with a `(ctrl+o to expand)` hint; `Ctrl+O` toggles the full result for every card.
- **Edit diffs**, `Edit` / `Write` / `MultiEdit` show a `+N -M lines` summary that
  expands (`Ctrl+O`) to a coloured diff, green additions, red deletions.
- **Status line**, while a turn runs a `✳` spinner sweeps with a status verb plus the
  elapsed time, token count, and `esc to interrupt`. Queued input you type while busy
  is dimmed until the turn ends. Past 60s the turn is flagged _stalled_, the spinner
  shifts to the warning hue and a `· still working` note appears, so a long or hung
  turn looks different from a fast one.
- **Agent tree**, a delegated sub-agent launch (the `Agent` / `Zeus` tools) renders
  with a `◯` child marker instead of the main thread's `⏺` bullet, so the agent
  hierarchy is visible at a glance (`⏺` main · `◯` sub-agent).
- **Task checklist**, when the model uses the task tools its list renders live below
  the conversation: `✔` done · `◉` in progress · `◻` pending · `✗` cancelled.
- **Context bar**, the header shows a sub-character fill bar of the context window
  (turns red past 80%, where auto-compaction is near).
- **Footer**, a hint bar lists the active keys and a colour-coded permission-mode
  badge (`⏸ plan`, `⏵⏵ accept edits` / `auto` / `bypass`); a `⚙ N shells` pill shows
  running background commands.
- **Tables**, GFM markdown tables render with box-drawing borders (`┌─┬─┐`). Inline
  markup inside a cell (`**bold**`, `` `code` ``) renders styled, and column widths use
  the cell's display width so the borders stay aligned. (Wide CJK/emoji still count as
  one cell each, so they can misalign, that would need a wcwidth table.)
- **Verification**, set `NAKATA_VERIFICATION_AGENT=1` to have a read-only auditor
  review each finished turn and append a `VERDICT: PASS / FAIL / PARTIAL` card.
- **Ultrathink**, include the word `ultrathink` (or `ultra think`) anywhere in your
  message to triple that turn's token budget (capped at 32k), giving a reasoning
  model room to deliberate more before answering.

## Bots (work on their own, on this Mac)

A bot is a role, a model, a working folder and a tool scope. `nakata bot run`
runs it headlessly and records the run; the desktop's Bots page shows the same
data.

```sh
nakata bot create ops --role "Keep the site building." --do Bash,Read,Write --cwd ~/Projects/site --model <id>
nakata bot plan ops --json '[{"id":"nightly","cron":"0 2 * * *","task":"Rebuild and push","catchup":"once"}]'
nakata bot run ops [--detach] [message]      # recorded run (default message: the bot's task)
nakata bot runs ops / run-show ops <run-id>  # history and audit (tools, files, result, tokens)
nakata bot approvals / approve <id> / deny <id>
nakata bot scheduler install | status | uninstall
nakata bot notify whatsapp <jid> | off        # ping for waiting approvals
nakata bot send <bot> <task> / board          # hand a task to a bot / read the board
```

- **Scope is default closed.** Only `do` and `ask` tools exist in a run; a bot
  with neither has no tools. `do` runs without asking (file writes only inside
  the bot's folder), `ask` waits for approval, `never` is blocked.
- **Outward actions always wait** in the approval queue, even when their tool
  is in `do`: push, delete, send (curl POST, mail, osascript), GitHub writes,
  publish, deploy, ssh/scp, logins, keychain, payments, MCP send/delete/…
  tools. The engine enforces this (`--bot-policy`), in every permission mode.
  An approval that is not decided in time (default 60 min) is a denial; the
  run's work clock is held while it waits.
- **Approve from** the desktop (Bots → Waiting for you), the CLI, or by
  replying `onay <id>` / `ret <id>` in the WhatsApp self-chat.
- **Bash in `do` is high trust.** The outward-action rules recognise common
  tools (git, curl, gh, ssh, mail, publishers, inline `python -c`/`node -e`
  network code, raw sockets), not every program a shell can run: a command
  hidden in a script (`sh push.sh`) is not caught. So when untrusted text can
  steer the bot (it has `WebFetch` or `WebSearch`, or the run was started by
  an inbox message), Bash asks before each command even if it is in `do`.
  `nakata bot create <name> --trust-bash` lets it run freely; `create` and
  `show` then print a warning. WhatsApp runs come from the owner's own chat
  and are not treated as untrusted.
- **Only the owner approves.** Hooks and auto mode cannot answer a bot's
  asks, and on macOS the bot's process tree runs under a Seatbelt profile
  that cannot write approval decisions or bot files (setuid tools other
  than `ps`/`top` do not run inside it; `NAKATA_BOT_SEATBELT=0` opts out).
- **Routines** use five-field cron. One LaunchAgent (`com.nakata.bots.scheduler`)
  ticks every minute and at login, desktop open or not. Runs missed while the
  Mac was off or asleep (or still busy past their time) are either caught up
  once (`catchup: "once"`, default) or skipped (`"skip"`); both are recorded.
  At most two runs at a time, one per bot. Each scheduled run starts a fresh
  session and sees the routine's previous answer; conversations with the bot
  keep their own thread.
- **Hand-offs**: a bot with `talksTo` gets the `BotSend` tool. The other bot
  runs the task; its answer reaches the asker as context on its next run.
  Chains stop after three hops.
- Bots whose tools are all core tools run with the lean prompt (`"lean": false`
  in the bot file opts out).
- Files live in `~/.nakata/bots/`: `<name>.json`, `runs/<name>/`, `approvals/`,
  `board.jsonl`, `scheduler.json`.

## Extending

- **User commands**, drop a markdown file at `.nakata/commands/<name>.md`
  (project) or `~/.nakata/commands/<name>.md` (user). The body is the prompt
  template; `$ARGUMENTS` = all args, `$1`..`$9` = positional. It becomes `/name`.
- **Skills**, `.nakata/skills/<name>/SKILL.md` with `name`/`description`
  frontmatter; the model can invoke them via the Skill tool. Complex or risky
  code changes automatically select the builtin `delivery-workflow`; simple and
  read-only tasks do not.
- **MCP servers**, list them in `.mcp.json` under `mcpServers`. Their tools,
  resources, usage instructions, and prompts are wired in; a server's prompts
  appear as `/mcp__<server>__<prompt>` slash commands.
- **Memory**, native `SVELKA.md` plus instruction/memory files used by other agent
  systems (project and user scope), and `~/.nakata/memory/*.md`, load into the
  system prompt.

## Build

```sh
bun run build        # standalone binary (bun build --compile) → ./svelka
```

Note: the build requires `--external react-devtools-core` (already in the script,
Ink imports that dev-only dep). The compiled binary was not run-verified in CI;
verify it on a real machine. The dev/install path (`bun link`) is verified.

## Architecture (one line)

One engine (`runAgent`) wrapped by retries / permission / session / hooks /
compaction, driven by both entrypoints, the headless CLI and the TUI, so every
feature lands once and both presentations get it.
