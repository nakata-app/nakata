// Build the built-in command registry with lazy module loading so startup
// never evaluates 110+ command modules (and their provider/studio/harness
// graphs) until a specific slash command is actually executed.

import { CommandRegistry } from "./registry.ts";
import type { LocalCommand, PromptCommand } from "./types.ts";

function lazyLocal(
	meta: { name: string; description: string; interactiveOnly?: boolean },
	load: () => Promise<LocalCommand>,
): LocalCommand {
	let cached: LocalCommand | undefined;
	return {
		type: "local",
		name: meta.name,
		description: meta.description,
		...(meta.interactiveOnly ? { interactiveOnly: true } : {}),
		async execute(input, ctx) {
			if (!cached) cached = await load();
			return cached.execute(input, ctx);
		},
	};
}

function lazyPrompt(
	meta: { name: string; description: string },
	load: () => Promise<PromptCommand>,
): PromptCommand {
	let cached: PromptCommand | undefined;
	return {
		type: "prompt",
		name: meta.name,
		description: meta.description,
		async execute(input, ctx) {
			if (!cached) cached = await load();
			return cached.execute(input, ctx);
		},
	};
}

export function buildCommandRegistry(): CommandRegistry {
	const registry = new CommandRegistry();
	registry.register(lazyLocal({ name: "help", description: "List available slash commands (or describe one: /help <name>)." }, () => import("./builtin/help.ts").then((m) => m.helpCommand)));
	registry.register(lazyLocal({ name: "status", description: "Show session status (model, cwd, tools, session file)." }, () => import("./builtin/status.ts").then((m) => m.statusCommand)));
	registry.register(lazyPrompt({ name: "context", description: "Summarize the current working context: what we're doing, the state, and the next step." }, () => import("./builtin/context.ts").then((m) => m.contextCommand)));
	registry.register(lazyLocal({ name: "model", description: "Show the current model and effort (set with --model / SVELKA_MODEL)." }, () => import("./builtin/model.ts").then((m) => m.modelCommand)));
	registry.register(lazyLocal({ name: "init", description: "Create a .nakata/ project config (settings.json) in the cwd." }, () => import("./builtin/init.ts").then((m) => m.initCommand)));
	registry.register(lazyLocal({ name: "import-claude", description: "Copy allow-listed permissions from Claude's settings.json into Nakata's user settings." }, () => import("./builtin/import-claude.ts").then((m) => m.importClaudeCommand)));
	registry.register(lazyLocal({ name: "clear", description: "Clear the conversation context (interactive mode).", interactiveOnly: true }, () => import("./builtin/clear.ts").then((m) => m.clearCommand)));
	registry.register(lazyLocal({ name: "copy", description: "Copy the last assistant response to the clipboard (interactive mode).", interactiveOnly: true }, () => import("./builtin/copy.ts").then((m) => m.copyCommand)));
	registry.register(lazyLocal({ name: "compact", description: "Summarise & trim the conversation context (interactive mode).", interactiveOnly: true }, () => import("./builtin/compact.ts").then((m) => m.compactCommand)));
	registry.register(lazyLocal({ name: "recap", description: "Where you left off. /recap = this session (TUI). /recap closed = last 5 closed (offline)." }, () => import("./builtin/recap.ts").then((m) => m.recapCommand)));
	registry.register(lazyLocal({ name: "exit", description: "Exit the session." }, () => import("./builtin/exit.ts").then((m) => m.exitCommand)));
	registry.register(lazyLocal({ name: "login", description: "Authenticate with the inference gateway (OAuth 2.0 + PKCE)." }, () => import("./builtin/login.ts").then((m) => m.loginCommand)));
	registry.register(lazyLocal({ name: "sso", description: "Manage optional company single sign-on (OIDC)." }, () => import("./builtin/sso.ts").then((m) => m.ssoCommand)));
	registry.register(lazyLocal({ name: "enterprise", description: "Remember and manage the optional Nakata Enterprise Security add-on." }, () => import("./builtin/enterprise.ts").then((m) => m.enterpriseCommand)));
	registry.register(lazyLocal({ name: "logout", description: "Clear stored authentication tokens." }, () => import("./builtin/logout.ts").then((m) => m.logoutCommand)));
	registry.register(lazyLocal({ name: "whoami", description: "Show the signed-in Pistachio account, plan, and entitlements." }, () => import("./builtin/whoami.ts").then((m) => m.whoamiCommand)));
	registry.register(lazyLocal({ name: "doctor", description: "Diagnose the Nakata setup (provider, auth, tools, runtime)." }, () => import("./builtin/doctor.ts").then((m) => m.doctorCommand)));
	registry.register(lazyLocal({ name: "config", description: "Show the resolved configuration (model, provider, permissions)." }, () => import("./builtin/config.ts").then((m) => m.configCommand)));
	registry.register(lazyLocal({ name: "permissions", description: "Show the active permission mode and allow/deny/ask rules." }, () => import("./builtin/permissions.ts").then((m) => m.permissionsCommand)));
	registry.register(lazyLocal({ name: "sandbox", description: "Show the Bash sandbox status (Seatbelt/Docker isolation)." }, () => import("./builtin/sandbox.ts").then((m) => m.sandboxCommand)));
	registry.register(lazyLocal({ name: "mcp", description: "MCP servers: /mcp [list [--json]|add <name>|search <query>|status|test]. Adding installs from a curated catalog, no JSON editing." }, () => import("./builtin/mcp.ts").then((m) => m.mcpCommand)));
	registry.register(lazyLocal({ name: "cost", description: "Show the session's token usage." }, () => import("./builtin/cost.ts").then((m) => m.costCommand)));
	registry.register(lazyLocal({ name: "continue", description: "Continue the most recent session (interactive only)." }, () => import("./builtin/continue.ts").then((m) => m.continueCommand)));
	registry.register(lazyLocal({ name: "fork", description: "Fork the current conversation into an independent copy (alias: /branch)." }, () => import("./builtin/fork.ts").then((m) => m.forkCommand)));
	registry.register(lazyLocal({ name: "branch", description: "Alias for /fork — fork the current conversation into an independent copy." }, () => import("./builtin/fork.ts").then((m) => m.forkCommand)));
	registry.register(lazyLocal({ name: "resume", description: "Open interactive conversation picker (search by title, sentence, keyword, #seq, or shortcut). Aliases: /switch, /conversation, /r." }, () => import("./builtin/resume.ts").then((m) => m.resumeCommand)));
	registry.register(lazyLocal({ name: "switch", description: "Alias for /resume — search and switch conversations." }, () => import("./builtin/resume.ts").then((m) => m.resumeCommand)));
	registry.register(lazyLocal({ name: "conversation", description: "Alias for /resume — search and switch conversations." }, () => import("./builtin/resume.ts").then((m) => m.resumeCommand)));
	registry.register(lazyLocal({ name: "r", description: "Shortcut for /resume — search and resume a conversation." }, () => import("./builtin/resume.ts").then((m) => m.resumeCommand)));
	registry.register(lazyLocal({ name: "audit", description: "Show the redacted tool-call audit trail (timestamp, tool, error, duration, input/result)." }, () => import("./builtin/audit.ts").then((m) => m.auditCommand)));
	registry.register(lazyLocal({ name: "test", description: "Run the project test suite and report pass/fail. /test watch runs bun test directly; /test <cmd> runs a custom command." }, () => import("./builtin/test.ts").then((m) => m.testCommand)));
	registry.register(lazyLocal({ name: "theme", description: "Show or set the TUI colour theme." }, () => import("./builtin/theme.ts").then((m) => m.themeCommand)));
	registry.register(lazyLocal({ name: "license", description: "Show plan/trial, set notify email, or activate: /license [<key>|email <addr>]." }, () => import("./builtin/license.ts").then((m) => m.licenseCommand)));
	registry.register(lazyLocal({ name: "trial", description: "Open-source BYOK info (free forever, no trial needed)." }, () => import("./builtin/trial.ts").then((m) => m.trialCommand)));
	registry.register(lazyLocal({ name: "pricing", description: "Show open-source BYOK info and optional cloud plans: /pricing [open]." }, () => import("./builtin/pricing.ts").then((m) => m.pricingCommand)));
	registry.register(lazyLocal({ name: "activate", description: "Activate plan via browser: open link → approve → license saved. Alias: /login for auth only." }, () => import("./builtin/activate.ts").then((m) => m.activateCommand)));
	registry.register(lazyLocal({ name: "key", description: "Manage BYOK provider keys (stored in ~/.nakata/keys.json, 0600). Usage: /key [<provider> <apikey> [--account] | remove <provider>]. A local key for the active provider unlocks single-agent coding forever on the free tier using your own quota (no trial clock, no license required). --account also associates it with your signed-in account for cross-device use." }, () => import("./builtin/key.ts").then((m) => m.keyCommand)));
	registry.register(lazyLocal({ name: "research-data", description: "Control privacy-preserving opt-in local product-improvement capture for Nakata R&D." }, () => import("./builtin/research-data.ts").then((m) => m.researchDataCommand)));
	registry.register(lazyLocal({ name: "credits", description: "Show remaining image credits (Coding plan, needs /activate)." }, () => import("./builtin/credits.ts").then((m) => m.creditsCommand)));
	registry.register(lazyLocal({ name: "output-style", description: "Show or set the output style (default / Explanatory / Learning)." }, () => import("./builtin/output-style.ts").then((m) => m.outputStyleCommand)));
	registry.register(lazyLocal({ name: "vim", description: "Toggle vim modal editing on the input line (TUI).", interactiveOnly: true }, () => import("./builtin/vim.ts").then((m) => m.vimCommand)));
	registry.register(lazyLocal({ name: "voice", description: "/voice: GPT Live terminal dictation + HTML/iPhone Lora bridge; /voice on|off; /voice status." }, () => import("./builtin/voice.ts").then((m) => m.voiceCommand)));
	registry.register(lazyLocal({ name: "listen", description: "Legacy alias; voice input now uses GPT Live via /voice on.", interactiveOnly: true }, () => import("./builtin/listen.ts").then((m) => m.listenCommand)));
	registry.register(lazyLocal({ name: "wake", description: "Legacy alias; always-on local wake/STT is retired in favor of GPT Live voice." }, () => import("./builtin/wake.ts").then((m) => m.wakeCommand)));
	registry.register(lazyLocal({ name: "bashes", description: "List background bash processes (run_in_background) and their status." }, () => import("./builtin/bashes.ts").then((m) => m.bashesCommand)));
	registry.register(lazyLocal({ name: "hooks", description: "List configured lifecycle hooks (from settings.hooks) by event." }, () => import("./builtin/hooks.ts").then((m) => m.hooksCommand)));
	registry.register(lazyLocal({ name: "memory", description: "List instruction/memory files loaded into the system prompt (AGENTS.md / CLAUDE.md + ~/.nakata/memory)." }, () => import("./builtin/memory.ts").then((m) => m.memoryCommand)));
	registry.register(lazyLocal({ name: "budget", description: "Analyze instruction file context budget: sizes, truncation, and per-section breakdown." }, () => import("./builtin/budget.ts").then((m) => m.budgetCommand)));
	registry.register(lazyLocal({ name: "ctx", description: "Context health monitor: occupancy, cache, instruction budget, compaction risk." }, () => import("./builtin/ctx.ts").then((m) => m.ctxCommand)));
	registry.register(lazyLocal({ name: "sharp-edges", description: "Proactive security scan: find dangerous APIs, hardcoded secrets, and banned patterns in the codebase." }, () => import("./builtin/sharp-edges.ts").then((m) => m.sharpEdgesCommand)));
	registry.register(lazyPrompt({ name: "rag", description: "RAG query: search codebase memory via mnemonics (semantic + keyword), rerank, and summarize findings." }, () => import("./builtin/rag.ts").then((m) => m.ragCommand)));
	registry.register(lazyLocal({ name: "sycophancy", description: "Score assistant responses for sycophancy patterns (banned phrases, hedging) in this session." }, () => import("./builtin/sycophancy.ts").then((m) => m.sycophancyCommand)));
	registry.register(lazyPrompt({ name: "coach", description: "Prompt engineering coach: analyze a prompt for weaknesses and suggest improvements." }, () => import("./builtin/coach.ts").then((m) => m.coachCommand)));
	registry.register(lazyPrompt({ name: "mcp-check", description: "Validate MCP server configuration and tool definitions against best practices." }, () => import("./builtin/mcp-check.ts").then((m) => m.mcpCheckCommand)));
	registry.register(lazyPrompt({ name: "mesh", description: "Agent mesh router: analyze a task and recommend orchestration strategy (Zeus/Fleet/Workflow/direct)." }, () => import("./builtin/mesh.ts").then((m) => m.meshCommand)));
	registry.register(lazyLocal({ name: "export", description: "Export the session transcript or an artifact to md, html (print-to-PDF), or svg. Usage: /export [--format md|html|svg] [--artifact <id>]" }, () => import("./builtin/export.ts").then((m) => m.exportCommand)));
	registry.register(lazyLocal({ name: "artifacts", description: "List, show, open, render, or share long outputs saved as artifacts. Usage: /artifacts | /artifacts show <id> | /artifacts open <id> | /artifacts render <id> | /artifacts share <id> | /artifacts path <id> | /artifacts dir" }, () => import("./builtin/artifacts.ts").then((m) => m.artifactsCommand)));
	registry.register(lazyPrompt({ name: "design", description: "Turn a one-line site description into a full design brief and build a runnable site." }, () => import("./builtin/design.ts").then((m) => m.designCommand)));
	registry.register(lazyLocal({ name: "subtitle", description: "Generate translated, synced subtitles for a video URL or local media file (whisper ASR + LLM translation, optional embed)." }, () => import("./builtin/subtitle.ts").then((m) => m.subtitleCommand)));
	registry.register(lazyLocal({ name: "image", description: "Generate or transform an image (Nakata Image Studio). /image <prompt> [--model] [--aspect] [--res] [--img file]." }, () => import("./builtin/image.ts").then((m) => m.imageCommand)));
	registry.register(lazyLocal({ name: "video", description: "Generate paid video (Seedance 2.0 / Kling 3.0 Pro). Coding plan. /video <prompt> [--model] [--img]." }, () => import("./builtin/video.ts").then((m) => m.videoCommand)));
	registry.register(lazyLocal({ name: "stylist", description: "AI Director: plan, generate, and evaluate a fashion look from person + garment references." }, () => import("./builtin/stylist.ts").then((m) => m.stylistCommand)));
	registry.register(lazyLocal({ name: "director", description: "AI Director: plan, generate, and evaluate a fashion look from person + garment references." }, () => import("./builtin/stylist.ts").then((m) => m.stylistCommand)));
	registry.register(lazyLocal({ name: "loop", description: "Re-run a prompt on a fixed interval (e.g. /loop 5m run the tests). /loop stop cancels; /loop alone shows status.", interactiveOnly: true }, () => import("./builtin/loop.ts").then((m) => m.loopCommand)));
	registry.register(lazyLocal({ name: "schedule", description: "Run a task ONCE at a future time (e.g. /schedule 5h run the tests). /schedule list, /schedule rm <n>." }, () => import("./builtin/schedule.ts").then((m) => m.scheduleCommand)));
	registry.register(lazyLocal({ name: "goal", description: "Set a goal Nakata keeps working toward until it is met (e.g. /goal tests pass). /goal clear cancels; /goal alone shows status.", interactiveOnly: true }, () => import("./builtin/goal.ts").then((m) => m.goalCommand)));
	registry.register(lazyLocal({ name: "models", description: "List all available models grouped by provider. --check probes each provider live (costs credits)." }, () => import("./builtin/models.ts").then((m) => m.modelsCommand)));
	registry.register(lazyLocal({ name: "mouse", description: "Configure TUI mouse mode: picker, select, full, copy, or native.", interactiveOnly: true }, () => import("./builtin/mouse.ts").then((m) => m.mouseCommand)));
	registry.register(lazyLocal({ name: "git", description: "Raw git command (read-only: status, log, diff, show, branch, remote, blame)." }, () => import("./builtin/git.ts").then((m) => m.gitCommand)));
	registry.register(lazyLocal({ name: "diff", description: "git diff, colourised. Subcommands: hunks (list), accept <idx>... (apply selected hunks)." }, () => import("./builtin/diff.ts").then((m) => m.diffCommand)));
	registry.register(lazyLocal({ name: "log", description: "git log --oneline (default 15 commits, change with /log N)." }, () => import("./builtin/gitlog.ts").then((m) => m.logCommand)));
	registry.register(lazyLocal({ name: "commit", description: "/commit <message> -- git add -A + git commit -m <message>." }, () => import("./builtin/commit.ts").then((m) => m.commitCommand)));
	registry.register(lazyLocal({ name: "pr-comments", description: "/pr-comments [PR#] -- show GitHub PR comments." }, () => import("./builtin/pr-comments.ts").then((m) => m.prCommentsCommand)));
	registry.register(lazyLocal({ name: "review-pr", description: "/review-pr [PR#] -- show the PR diff (forward it to the model for review)." }, () => import("./builtin/review-pr.ts").then((m) => m.reviewPrCommand)));
	registry.register(lazyLocal({ name: "fast", description: "Switch the active model to a faster variant (interactive mode).", interactiveOnly: true }, () => import("./builtin/fast.ts").then((m) => m.fastCommand)));
	registry.register(lazyLocal({ name: "effort", description: "Show or set reasoning effort (low | medium | high | max | ultracode). Affects model reasoning depth, token budget, and workflow worker intensity." }, () => import("./builtin/effort.ts").then((m) => m.effortCommand)));
	registry.register(lazyLocal({ name: "thinking", description: "Show or hide the reasoning blocks in the TUI (on | off).", interactiveOnly: true }, () => import("./builtin/thinking.ts").then((m) => m.thinkingCommand)));
	registry.register(lazyLocal({ name: "cothink", description: "Run the think-tool scratchpad reasoning benchmark on Nakata's own provider: assisted (think tool) vs control, per model × effort. Usage: /cothink [--model M]... [--effort off|low|medium|high]..." }, () => import("./builtin/cothink.ts").then((m) => m.cothinkCommand)));
	registry.register(lazyLocal({ name: "cd", description: "Change the working directory (interactive mode).", interactiveOnly: true }, () => import("./builtin/cd.ts").then((m) => m.cdCommand)));
	registry.register(lazyLocal({ name: "terminal", description: "Hand the TTY over to a real shell (Nakata interactive mode).", interactiveOnly: true }, () => import("./builtin/terminal.ts").then((m) => m.terminalCommand)));
	registry.register(lazyLocal({ name: "add-dir", description: "Add a directory to the working set (interactive mode).", interactiveOnly: true }, () => import("./builtin/add-dir.ts").then((m) => m.addDirCommand)));
	registry.register(lazyPrompt({ name: "workflow", description: "Dynamic multi-stage orchestration: the Director decomposes your goal into a pipeline of stages, fans Zeus workers out in parallel per stage, then synthesises a final result. Supports --pattern code-review|research|implement|audit|general." }, () => import("./builtin/workflow.ts").then((m) => m.workflowCommand)));
	registry.register(lazyPrompt({ name: "ultracode", description: "Adversarial multi-reviewer mode: dispatches parallel Zeus workers (scout, reviewer, tester, linter, verifier) to audit the task, then synthesises a verdict with a concrete action list." }, () => import("./builtin/ultracode.ts").then((m) => m.ultracodeCommand)));
	registry.register(lazyPrompt({ name: "security-review", description: "Adversarial security audit of the pending changes: captures the branch diff, walks it against a vulnerability taxonomy (injection, auth, secrets, path traversal, SSRF, crypto, and more), and reports findings with severity and remediation." }, () => import("./builtin/security-review.ts").then((m) => m.securityReviewCommand)));
	registry.register(lazyLocal({ name: "btw", description: "Ask a quick side question with full conversation context (no tools, not saved).", interactiveOnly: true }, () => import("./builtin/btw.ts").then((m) => m.btwCommand)));
	registry.register(lazyLocal({ name: "answer", description: "Show the last model response in a full-screen overlay panel.", interactiveOnly: true }, () => import("./builtin/answer.ts").then((m) => m.answerCommand)));
	registry.register(lazyLocal({ name: "release-notes", description: "Show recent Nakata changes from git history." }, () => import("./builtin/release-notes.ts").then((m) => m.releaseNotesCommand)));
	registry.register(lazyLocal({ name: "terminal-setup", description: "Diagnose terminal colour, links, tmux/SSH, and alt-screen support.", interactiveOnly: true }, () => import("./builtin/terminal-setup.ts").then((m) => m.terminalSetupCommand)));
	registry.register(lazyLocal({ name: "bug", description: "Open a bug report for Nakata." }, () => import("./builtin/bug.ts").then((m) => m.bugCommand)));
	registry.register(lazyLocal({ name: "ide", description: "Open the current working directory (or a file) in your IDE." }, () => import("./builtin/ide.ts").then((m) => m.ideCommand)));
	registry.register(lazyLocal({ name: "install-github", description: "Install the Nakata GitHub App to enable PR review and repo access." }, () => import("./builtin/install-github.ts").then((m) => m.installGithubCommand)));
	registry.register(lazyLocal({ name: "agents", description: "List agent definitions stored in ~/.nakata/agents/ (legacy ~/.svelka/agents is also read)." }, () => import("./builtin/agents.ts").then((m) => m.agentsCommand)));
	registry.register(lazyLocal({ name: "rewind", description: "Roll the session back to an earlier user turn. /rewind lists turns; /rewind <n> truncates." }, () => import("./builtin/rewind.ts").then((m) => m.rewindCommand)));
	registry.register(lazyLocal({ name: "stats", description: "Aggregate usage across all sessions in this directory." }, () => import("./builtin/stats.ts").then((m) => m.statsCommand)));
	registry.register(lazyLocal({ name: "rename", description: "Name the current session (shown in /resume). /rename <name>, or /rename alone to show it." }, () => import("./builtin/rename.ts").then((m) => m.renameCommand)));
	registry.register(lazyLocal({ name: "upgrade", description: "Update Nakata to the latest published version (npm install only)." }, () => import("./builtin/upgrade.ts").then((m) => m.upgradeCommand)));
	registry.register(lazyLocal({ name: "usage", description: "Show daily, weekly, cumulative, cost, or current-session token usage." }, () => import("./builtin/usage.ts").then((m) => m.usageCommand)));
	registry.register(lazyLocal({ name: "skills", description: "Browse, fork, create, write, or append skills. Usage: /skills list | fork <name> | create <name> [--desc ...] | write <name> <body...> | append <name> <text...> [--scope user|project]" }, () => import("./builtin/skills.ts").then((m) => m.skillsCommand)));
	registry.register(lazyLocal({ name: "proof", description: "Show commit proof chain (provenance, receipts, verify)." }, () => import("./builtin/proof.ts").then((m) => m.proofCommand)));
	registry.register(lazyLocal({ name: "security", description: "White-box source security scan with optional Hermes live validation. Add --live to probe a dev server or pass an authorized URL." }, () => import("./builtin/security.ts").then((m) => m.securityCommand)));
	registry.register(lazyLocal({ name: "decisions", description: "View or record conscious decisions NOT to do something. Surfaces past refusals so future sessions don't re-litigate them." }, () => import("./builtin/decisions.ts").then((m) => m.decisionsCommand)));
	registry.register(lazyLocal({ name: "whatsapp", description: "Connect your own WhatsApp account. No args opens the interactive picker; pass a phone number to set up directly." }, () => import("./builtin/whatsapp.ts").then((m) => m.whatsappCommand)));
	registry.register(lazyLocal({ name: "shadow", description: "Inspect counterfactual decision intelligence: status, ranked decision edges, and history." }, () => import("./builtin/shadow.ts").then((m) => m.shadowCommand)));
	registry.register(lazyLocal({ name: "taint", description: "Indirect prompt-injection firewall: status, scan text, run test vectors, inspect the ledger." }, () => import("./builtin/taint.ts").then((m) => m.taintCommand)));
	registry.register(lazyLocal({ name: "taste", description: "Inspect and control learned taste: status, inspect, reject, adaptive, learn, export, import." }, () => import("./builtin/taste.ts").then((m) => m.tasteCommand)));
	registry.register(lazyLocal({ name: "sessions", description: "List recent sessions, or search transcripts: /sessions | /sessions <path> | /sessions search <query> [<path>] [--limit N]" }, () => import("./builtin/sessions.ts").then((m) => m.sessionsCommand)));
	registry.register(lazyLocal({ name: "swarms", description: "List delegate sessions (Zeus/Fleet/Nest/Swarm), active and completed. In the TUI this opens the fullscreen inspector." }, () => import("./builtin/swarms.ts").then((m) => m.swarmsCommand)));
	registry.register(lazyLocal({ name: "tree", description: "Show the current session timeline and branch from a user turn." }, () => import("./builtin/tree.ts").then((m) => m.treeCommand)));
	registry.register(lazyLocal({ name: "improve", description: "Run two isolated development candidates with bounded repair, executed checks, independent review, and evidence-based learning. Usage: /improve <goal>" }, () => import("./builtin/improve.ts").then((m) => m.improveCommand)));
	registry.register(lazyLocal({ name: "evolve", description: "Inspect durable episode clusters, evolution proposals, and learned organization telemetry." }, () => import("./builtin/evolve.ts").then((m) => m.evolveCommand)));
	registry.register(lazyPrompt({ name: "refine", description: "Evidence-driven self-improvement: review recent episode trajectories and update your skills via SkillManage. Usage: /refine [N] [--dry]" }, () => import("./builtin/refine.ts").then((m) => m.refineCommand)));
	registry.register(lazyLocal({ name: "wire", description: "Wire: /wire [send|listen|ledger|status|discover|whoami|help]" }, () => import("./builtin/wire.ts").then((m) => m.wireCommand)));
	registry.register(lazyLocal({ name: "learn-status", description: "Show learned evidence exposures and assessed outcomes without claiming causation." }, () => import("./builtin/learn-status.ts").then((m) => m.learnStatusCommand)));
	registry.register(lazyLocal({ name: "redteam-strategy", description: "Inspect or explicitly approve/reject a hidden-evaluated Red Team strategy candidate. User-only; not exposed through the model SlashCommand tool." }, () => import("./builtin/redteam-strategy.ts").then((m) => m.redteamStrategyCommand)));
	registry.register(lazyLocal({ name: "undo", description: "Roll back the agent's most recent file change (Write/Edit/MultiEdit). Use /undo list to see recorded changes." }, () => import("./builtin/undo.ts").then((m) => m.undoCommand)));
	return registry;
}

export { CommandRegistry } from "./registry.ts";
export { loadUserCommands, registerUserCommands } from "./user-loader.ts";
export { loadSkillCommands, registerSkillCommands } from "./skill-loader.ts";
export { parseSlashCommand } from "./parser.ts";
export { dispatchCommand } from "./dispatch.ts";
export type { DispatchResult } from "./dispatch.ts";
export type {
	Command,
	CommandContext,
	CommandInput,
	CommandType,
} from "./types.ts";
