#!/usr/bin/env bun
// Unified `nakata` entrypoint. One installed command, two presentations of the
// SAME engine:
//   • interactive terminal, no prompt flag → the Ink TUI
//   • top-level --help/-h → lightweight help; -p/--print or piped stdin → headless CLI
// Dispatch by dynamic import: the chosen module's top-level main() runs (and
// exits) on import, reading the same process.argv. No engine code lives here.

// Mark this entrypoint as an ES module so top-level `await` below is valid under
// every tsconfig (the project build forces module detection; a stricter/default
// config would otherwise reject the awaits). No runtime effect.
export {};

import { join } from "node:path";
import pkg from "../package.json";
import { CLI_HELP_TEXT, isTopLevelHelpRequest } from "../src/cli/help.ts";
import type { ExitRecord } from "../src/interactive-core/journal.ts";

type RuntimeSetup = {
	createLifecycleJournal: typeof import("../src/interactive-core/journal.ts").createLifecycleJournal;
	nakataStateHome: typeof import("../src/compat/nakata-storage.ts").nakataStateHome;
	runtimeHome: typeof import("../src/profile/runtime.ts").runtimeHome;
};

let runtimeSetup: RuntimeSetup | undefined;
async function initializeRuntime(): Promise<RuntimeSetup> {
	if (runtimeSetup) return runtimeSetup;
	const env = await import("../src/compat/nakata-env.ts");
	const storage = await import("../src/compat/nakata-storage.ts");
	const journal = await import("../src/interactive-core/journal.ts");
	const profile = await import("../src/profile/runtime.ts");
	env.installNakataEnvAliases();
	storage.ensureNakataHomeStorage(profile.runtimeHome());
	runtimeSetup = {
		createLifecycleJournal: journal.createLifecycleJournal,
		nakataStateHome: storage.nakataStateHome,
		runtimeHome: profile.runtimeHome,
	};
	return runtimeSetup;
}

// Single TUI: the immediate-mode core (src/tui2/entry.ts). The old React/Ink
// render path was removed; there is no TUI to select, so SVELKA_TUI is no
// longer read here.

const rawArgs = process.argv.slice(2);
if (rawArgs.includes("--wire-agent-bridge")) {
 await initializeRuntime();
 const { runWireAgentBridge } = await import("../src/tools/wire-agent-bridge.ts");
 await runWireAgentBridge();
 process.exit(0);
}
// Workbench is the normal interactive terminal, not a second browser app. Keep
// the subcommand as a discoverable alias while removing it before TUI dispatch.
const workbenchRequested = rawArgs[0] === "workbench";
const args = workbenchRequested ? rawArgs.slice(1) : rawArgs;

// Preserve the existing dispatcher precedence while keeping top-level help
// outside the compatibility, storage, journal, profile, and engine import graph.
if (args.includes("--version") || args.includes("-v")) {
	// Build fingerprint: baked in by scripts/build-nakata.sh at --compile time.
	// When absent (running straight from source via `bun bin/nakata.ts`) we say
	// so explicitly, so a compiled binary can never be mistaken for live source.
	const buildRev = process.env.NAKATA_BUILD_REV ?? process.env.SVELKA_BUILD_REV;
	const buildTime = process.env.NAKATA_BUILD_TIME ?? process.env.SVELKA_BUILD_TIME;
	const fingerprint = buildRev
		? ` (build ${buildRev}${buildTime ? ` · ${buildTime}` : ""})`
		: " (dev/source · not a compiled build)";
	process.stdout.write(`nakata ${pkg.version}${fingerprint}\n`);
	process.exit(0);
}
if (isTopLevelHelpRequest(rawArgs)) {
	process.stdout.write(CLI_HELP_TEXT);
	process.exit(0);
}

const { createLifecycleJournal, nakataStateHome, runtimeHome } = await initializeRuntime();

// Durable exit ledger: every process termination class is attributable.
// Append-only JSONL, one record per intentional exit or top-level failure.
// Resolve the runtime home lazily: headless profile activation happens inside
// the dynamically imported CLI module, so an eager journal would bind to the
// host home before SVELKA_RUNTIME_HOME is switched to the profile home.
// Never includes prompt or tool payload content.
let exitJournal: ReturnType<typeof createLifecycleJournal> | undefined;
function getExitJournal(): ReturnType<typeof createLifecycleJournal> {
	return (exitJournal ??= createLifecycleJournal(
		join(nakataStateHome(runtimeHome()), "exit-ledger.jsonl"),
	));
}
let exitRecorded = false;
function recordExit(record: Omit<ExitRecord, "at" | "pid" | "rss">): void {
	if (exitRecorded) return;
	exitRecorded = true;
	try {
		getExitJournal().appendExit({
			...record,
			at: new Date().toISOString(),
			pid: process.pid,
			rss: process.memoryUsage?.().rss ?? 0,
		});
	} catch {
		// Ledger failure must not break the exit path.
	}
}

// A closed/aborted terminal (tmux detach, terminal window close, piped output
// consumer exiting early) must not crash the engine mid-write. EPIPE/EIO on
// stdout/stderr are normal teardown signals, not bugs; crash.log was full of
// them (ink render, MCP manager log, headless result write). Swallow both
// codes process-wide so every code path (TUI render, MCP log, headless write)
// is covered without per-callsite handling.
for (const stream of [process.stdout, process.stderr] as const) {
	stream.on("error", (err: NodeJS.ErrnoException) => {
		if (err.code === "EPIPE" || err.code === "EIO") {
			recordExit({ kind: "terminal", phase: "io", errorCode: err.code });
			process.exit(0);
		}
		throw err;
	});
}

// Explicit headless intents: a one-shot prompt, or asking for help.
const explicitHeadless = args.some(
	(a) => a === "-p" || a === "--print" || a === "-h" || a === "--help",
);
// The TUI needs a real terminal on BOTH ends (it renders + reads keys); anything
// piped/redirected is headless. Mirrors the TUI's own guard.
const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);

if (workbenchRequested) {
	// `nakata workbench` (alias: board): the full-screen terminal kanban board
	// (cards + agent delegation + git + worktree panels). Checked FIRST so the
	// subcommand can never fall through to the headless/TUI dispatch below (which
	// is exactly the bug that made `nakata workbench` open the normal chat UI
	// instead of the board). Parse an optional --cwd; default to the current dir.
	let boardCwd = process.cwd();
	for (let i = 0; i < args.length; i += 1) {
		if (args[i] === "--cwd") boardCwd = args[i + 1] ?? boardCwd;
	}
	try {
		const { startBoardTui } = await import("../src/workbench/board-tui.ts");
		startBoardTui({ cwd: boardCwd });
		recordExit({ kind: "normal", phase: "workbench" });
	} catch (err) {
		recordExit({
			kind: "error",
			phase: "workbench",
			errorCode: err instanceof Error ? err.name : "unknown",
		});
		throw err;
	}
} else if (args[0] === "login" || args[0] === "logout") {
	// `nakata login` / `nakata logout`: the OAuth + PKCE browser flow from the
	// terminal, mirroring `claude login`. The same logic already
	// exists as the in-TUI /login and /logout commands; this branch just exposes
	// it as a first-class subcommand so a clean machine can authenticate without
	// launching the TUI. Checked BEFORE the TTY guard: login works over piped
	// stdio too (the browser is opened out-of-band).
	const { loginCommand } = await import("../src/commands/builtin/login.ts");
	const { logoutCommand } = await import("../src/commands/builtin/logout.ts");
	const cmd = args[0] === "login" ? loginCommand : logoutCommand;
	const subArgs = args.slice(1);
	const outcome = await cmd.execute(
		{ args: subArgs, raw: args.join(" ") },
		{
			cwd: process.cwd(),
			sessionId: "cli-login",
			sessionPath: nakataStateHome(runtimeHome()),
			model: "",
			settings: {},
			toolNames: [],
			commands: [],
		},
	);
	process.stdout.write(`${outcome.content}\n`);
	process.exit(outcome.isError ? 1 : 0);
} else if (args[0] === "bot") {
	const { botMain } = await import("../src/bots/cli.ts");
	process.exit(await botMain(args.slice(1)));
} else if (args[0] === "acp") {
	// ACP (Agent Client Protocol) server: JSON-RPC 2.0 over stdio. Same engine as
	// the TUI/headless, driven by an editor client (Zed, etc.). Checked BEFORE the
	// TTY guard because ACP always runs over piped stdio (never a terminal).
	const { main } = await import("../src/acp/server.ts");
	await main();
} else if (explicitHeadless || !interactive) {
	try {
		await import("../src/cli/headless.ts");
		recordExit({ kind: "normal", phase: "headless" });
	} catch (err) {
		recordExit({
			kind: "error",
			phase: "headless",
			errorCode: err instanceof Error ? err.name : "unknown",
		});
		throw err;
	}
} else {
	// Wire auto-listen is on by default so a peer message arrives and is handled
	// with zero setup (the Claude-Code-like flow). The old block risk —
	// startWireListener() spawns the external `wire` CLI synchronously and a
	// wedged binary could freeze the loop before the first TUI frame — is handled
	// at the call site: entry.ts defers the first attempt off the render path
	// (setTimeout) so the UI always paints first, then retries. Opt out with
	// SVELKA_WIRE_AUTOLISTEN=0; `/wire listen` also remains available.

	// The TUI guards its main() behind `import.meta.main` so tests can import the
	// App component without launching the terminal UI. Under this dispatcher the
	// module is dynamically imported (import.meta.main is false there), so call
	// the exported main() explicitly, otherwise the TUI silently never starts.
	// --- 2026-08-09: swap-guard kaldirildi. Panel basdan yazildi, Nakata
	// bellek sizdirmiyor; swap'i yiyenler harici surecler.
	// SIGKILL korumasi wrapper'in --continue kurtarma katmaniyla saglanir.
	// Single TUI: the immediate-mode core (src/tui2/entry.ts). The old React/Ink
	// render path (shared/index.tsx main()/Root) was removed; shared/index.tsx now
	// exports only the shared TUI runtime (buildTuiRuntime, modelSwitchMessage)
	// that the core path imports. There is no second TUI to select anymore.
	const useTui2 =
		rawArgs.includes("--tui2") ||
		process.env.NAKATA_TUI === "2" ||
		process.env.SVELKA_TUI === "2";
	const main = useTui2
		? (await import("../src/tui2/entry.ts")).coreMain
		: (await import("../src/tui3/entry.ts")).tui3Main;
	try {
		await main();
		recordExit({ kind: "normal", phase: "tui" });
	} catch (err) {
		// Missing-key is expected first-run state: buildTuiRuntime throws before Ink
		// renders, so the terminal is clean. Print the onboarding message plainly.
		if (err && (err as { isCredentialsError?: boolean }).isCredentialsError) {
			recordExit({ kind: "error", phase: "bootstrap", errorCode: "credentials" });
			process.stderr.write(`${(err as Error).message}\n`);
			process.exit(1);
		}
		recordExit({
			kind: "error",
			phase: "tui",
			errorCode: err instanceof Error ? err.name : "unknown",
		});
		throw err;
	}
}