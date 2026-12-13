/** Lightweight, dependency-free CLI help shared by the binary dispatcher and headless entrypoint. */
export const CLI_HELP_TEXT = `nakata, agentic CLI (headless)

Usage:
  nakata -p "<prompt>"             run a single prompt
  echo "<prompt>" | nakata         read the prompt from stdin

Session continuation:
  -c, --continue                   continue the most recent session in this dir
  -r, --resume <id>                continue a specific session by id

Output:
  --input-format <stream-json>    keep stdin open for JSON user messages
  --output-format <text|json|stream-json>
                                   human stream (default), one json result object,
                                   or one NDJSON event line per engine event
  --ask-stdin                      with stream-json: emit AskUserQuestion as an
                                   {"type":"ask_user"} line and read the answer
                                   from stdin ({"type":"ask_answer"}) instead of
                                   auto-picking the first option
  --json-schema <schema>           constrain the final output to JSON matching this
                                   JSON Schema (implies --output-format json)

Model / limits:
  --profile <name>                  run inside an isolated profile
  --model <id>                     override the model for this run
  --max-turns <n>                  cap the agentic loop by turn count (runaway / cost guard)
  --max-time <seconds>             cap the agentic loop by wall-clock time (or NAKATA_MAX_TIME; legacy SVELKA_MAX_TIME also works)
  --append-system-prompt <text>    extra system-prompt instructions for this run
  --best-of-n <N>                  run the prompt N ways in isolated git worktrees
                                   and pick the best (headless only; N=2..5)
  --lean                           Core tools; all MCP servers deferred until requested
                                   (also NAKATA_LEAN=1; legacy SVELKA_LEAN=1 works). Cuts tool-schema + MCP prompt bloat.
  --full                           Skip the TUI startup picker and use the full surface
  --super-agent                    Use durable Router/Worker orchestration for this run
                                   Both roles inherit --model by default; no automatic downgrade.
                                   Override routing with NAKATA_ROUTER_MODEL and execution with
                                   NAKATA_WORKER_MODEL. These are exact model IDs, not size labels.

Permissions:
  --permission-mode <mode>         default | acceptEdits | plan | bypassPermissions | dontAsk
  --allowedTools <list>            comma-separated allow rules (e.g. "Read,Bash(git status:*)")
  --disallowedTools <list>         comma-separated deny rules (absolute, override any mode)
  --dangerously-skip-permissions   alias for --permission-mode bypassPermissions (deny rules still win)
  --auto, --auto-mode              auto mode: auto-approve SAFE tools (in-cwd edits,
                                   fs/read-only bash, read-only web) + auto-resume;
                                   risky tools still ask, deny still wins

Other:
  --auto-resume                    after guard/error stops, checkpoint and schedule --continue
  --stop-auto-resume <sessionId>    remove that session's auto-resume launchd job
  -v, --version                    print the version and exit
  -h, --help                       show this help

Slash commands (typed as the prompt, e.g. -p "/help") and user commands in
.nakata/commands/*.md are also available; MCP servers from .mcp.json expose their
prompts as /mcp__<server>__<prompt>.
`;

/**
 * Preserve dispatcher precedence: bridge/version and explicit subcommands own
 * their flags. Only a top-level help request may bypass engine initialization.
 */
export function isTopLevelHelpRequest(args: readonly string[]): boolean {
	if (args.includes("--wire-agent-bridge")) return false;
	if (args.includes("--version") || args.includes("-v")) return false;
	const command = args[0];
	if (
		command === "workbench" ||
		command === "login" ||
		command === "logout" ||
		command === "bot" ||
		command === "acp"
	) {
		return false;
	}
	return args.includes("--help") || args.includes("-h");
}
