#!/usr/bin/env bun
// Smoke test for TUI slash-command routing invariants. The interactive TUI has
// local handlers for commands that mutate live UI/session state; those handlers
// must stay before the generic registry dispatch, or live-only commands degrade
// into headless-style text and /theme stops applying immediately in the TUI.
//
// ARCHITECTURE NOTE (2026-11): the slash-routing logic now lives in
// `src/tui2/slash-dispatch.ts` (`dispatchTuiSlashCommand()`), invoked from
// `submit()` in `src/tui2/entry.ts`:
//   - `submit()` checks busy-queue bypass & `pendingVideoFlags` first, then calls
//     `dispatchTuiSlashCommand(text, ...)` on `/...` input,
//   - `dispatchTuiSlashCommand` parses `const [name, ...args] = text.slice(1).split(...)`,
//   - runs a chain of `if (name === "X") { ... return true; }` local handlers,
//   - falls through to generic `dispatchCommand(runtime.commandRegistry, ...)`.
// Loop/goal judge checks live in `src/tui2/loop-controller.ts`, picker/overlay
// chrome is exposed by `view.ts`, and queue drain / auto-compact live in
// `src/tui2/shared/run-turn.ts`. This test verifies all of those owning modules.

import { readFileSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { buildCommandRegistry } from "../src/commands/index.ts";
import { getTheme } from "../src/tui2/shared/theme.ts";
import { renderThemePicker } from "../src/tui2/view.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

function indexOfNeedle(source: string, needle: string): number {
	return source.indexOf(needle);
}

function main(): void {
	const entry = readFileSync("src/tui2/entry.ts", "utf8");
	const slash = readFileSync("src/tui2/slash-dispatch.ts", "utf8");
	const loopCtl = readFileSync("src/tui2/loop-controller.ts", "utf8");
	const view = readFileSync("src/tui2/view.ts", "utf8");
	const runTurn = readFileSync("src/tui2/shared/run-turn.ts", "utf8");
	// The local slash handlers and the generic fallback live in slash-dispatch.ts;
	// anchor "generic dispatch" on its fall-through dispatchCommand call.
	const source = slash;
	const generic = indexOfNeedle(source, "void dispatchCommand(");
	check("generic registry dispatch block exists", generic > 0);

	// Local TUI handlers dispatch on a bare `name === "X"` (the command word was
	// destructured out of the raw text) and MUST appear before the generic
	// dispatchCommand fall-through so live-only commands never degrade to prose.
	const specialCommands = [
		"vim",
		"model",
		"video",
		"effort",
		"theme",
		"clear",
		"copy",
		"btw",
		"continue",
	];
	for (const name of specialCommands) {
		const marker = `name === "${name}"`;
		const i = indexOfNeedle(source, marker);
		check(`TUI special /${name} handler exists before generic dispatch`, i > 0 && i < generic);
	}

	// /stylist and /director share one handler: `name === "stylist" || name === "director"`.
	check("TUI special /stylist handler exists before generic dispatch", (() => {
		const i = indexOfNeedle(source, 'name === "stylist" || name === "director"');
		return i > 0 && i < generic;
	})());

	// /subtitle with no args opens the picker chain before generic dispatch.
	check("TUI special /subtitle handler exists before generic dispatch", (() => {
		const i = indexOfNeedle(source, 'name === "subtitle" && args.length === 0');
		return i > 0 && i < generic;
	})());

	// /thinking is a live local slash handler. It must be parsed inside the slash
	// block and handled before generic registry dispatch.
	check("/thinking local handler exists before generic dispatch", (() => {
		const slashEntry = indexOfNeedle(entry, 'text.startsWith("/"))');
		const dispatchCall = indexOfNeedle(entry, "dispatchTuiSlashCommand(text,");
		const parse = indexOfNeedle(source, "const [name, ...args] = text.slice(1)");
		const thinking = indexOfNeedle(source, 'name === "thinking"');
		return (
			slashEntry > 0 &&
			dispatchCall > slashEntry &&
			parse > 0 &&
			thinking > parse &&
			thinking < generic
		);
	})());

	// Mid-turn live commands (model/effort/theme/btw/thinking) bypass the busy
	// queue via a regex on the raw text; everything else typed while busy is
	// pushed onto pendingRef. The regex gate must precede the push.
	check("mid-turn live commands bypass the busy queue (every slash command)", (() => {
		const gate = indexOfNeedle(entry, "const liveSlash =");
		const guard = indexOfNeedle(entry, "if (busy && !liveSlash)");
		// A second pendingRef push exists earlier (the peer-message path); anchor
		// on the one inside this busy-queue guard.
		const push = guard > 0 ? entry.indexOf("pendingRef.current.push(text)", guard) : -1;
		// Match the live-command regex loosely: it lists all five bypass commands
		// and is applied to the raw text. Avoid pinning the exact escape sequence.
		const regexOk =
			entry.includes("const liveSlash = /^\\/\\S/.test(text)") &&
			entry.indexOf(".test(text)", gate) > gate &&
			entry.indexOf(".test(text)", gate) < guard;
		return gate > 0 && guard > gate && push > guard && regexOk;
	})());

	// /btw is a no-tools one-turn side call rendered in a dismissible overlay;
	// it must never own the main busy/turn state (no `busy = true`, no runTurn).
	check("/btw is a no-tools one-turn side call that never owns main busy state", (() => {
		const start = indexOfNeedle(entry, "const startBtw =");
		const end = start > 0 ? entry.indexOf("const pttStart =", start) : -1;
		if (start < 0 || end < 0) return false;
		const block = entry.slice(start, end);
		return (
			block.includes("readSessionAsync(") &&
			block.includes("btwOverlay = {") &&
			block.includes("tools: []") &&
			block.includes("maxTurns: 1") &&
			block.includes("compact: { enabled: true }") &&
			!block.includes("busy = true") &&
			!block.includes("runTurn(") &&
			!block.includes("pendingRef.current")
		);
	})());

	// /btw renders through a dismissible overlay, not transcript messages.
	check("/btw uses a dismissible overlay instead of transcript messages", (() => {
		return (
			entry.includes("btwOverlay") &&
			view.includes("btwOverlay") &&
			view.includes("renderBtwOverlay(")
		);
	})());

	// The turn-end drain filters command attempts away from the model so the
	// model never "answers" a queued slash command as prose.
	check("engine drain filters command attempts away from the model", (() => {
		const drain = indexOfNeedle(runTurn, "drainPendingUserMessages: () => {");
		return drain > 0 && runTurn.indexOf("deps.isCommandAttempt(t)", drain) > drain;
	})());

	// Auto-compaction creates its own synthetic Compact tool lifecycle before the
	// main engine starts. Both its success and recovery paths must close that
	// same row; otherwise TUI2 renders Compacting… forever from the live clock.
	check("auto-compaction settles its Compact tool on success and failure", (() => {
		const start = indexOfNeedle(runTurn, "const compactId = `auto-compact-");
		const end = start > 0 ? runTurn.indexOf('mark("after-compact")', start) : -1;
		if (start < 0 || end < 0) return false;
		const block = runTurn.slice(start, end);
		const settle = indexOfNeedle(block, "const settleCompact =");
		const toolStart = indexOfNeedle(block, 'type: "tool_call"');
		const toolResult = indexOfNeedle(block, 'type: "tool_result"');
		const success = indexOfNeedle(block, "settleCompact(\n\t\t\t\t`Context compacted");
		const failure = indexOfNeedle(block, 'settleCompact("Compaction failed; continuing with existing context.", true)');
		return (
			settle >= 0 &&
			toolStart >= 0 &&
			toolResult >= 0 &&
			success > toolStart &&
			failure > success &&
			block.includes("deps.onEngineEvent?.(event)") &&
			block.includes("applyEngineEvent(current, event)")
		);
	})());

	// The goal-check judge runs against the live model ref (modelRef.current),
	// so its verdict always reflects the model in effect at check time.
	check("goal check judge uses the live model ref", (() => {
		const start = indexOfNeedle(loopCtl, "const runGoalCheck =");
		const block = start > 0 ? loopCtl.slice(start) : "";
		return block.includes("model: runTurnDeps.modelRef.current");
	})());

	// The generic dispatch is fed the LIVE command context, not a boot snapshot.
	// The live context is captured into `dispatchCtx` just above the dispatch
	// (so onProgress can be wired for long commands) and passed into the call,
	// rather than a `runtime.getLiveContext()` literal sitting after the call.
	check("generic dispatch uses live command context, not boot snapshot", (() => {
		const ctxAssign = source.lastIndexOf("const dispatchCtx = runtime.getLiveContext()", generic);
		return ctxAssign > 0 && ctxAssign < generic && source.indexOf("dispatchCtx", generic) > generic;
	})());

	// Bare /video opens a 4-step picker chain (model -> duration -> res -> aspect)
	// and stashes the chosen flags in pendingVideoFlags for the follow-up prompt.
	check("bare /video opens a 4-step picker chain (model->duration->res->aspect)", (() => {
		const start = indexOfNeedle(source, 'name === "video" && args.length === 0');
		if (start < 0 || start > generic) return false;
		const block = source.slice(start, source.indexOf('name === "model"', start));
		return (
			block.includes("step 1/4") && block.includes("step 2/4") &&
			block.includes("step 3/4") && block.includes("step 4/4") &&
			block.includes("deps.setPendingVideoFlags(")
		);
	})());

	// The stashed video flags are consumed at the very top of submit(), before
	// the slash-command block runs, so the follow-up prompt is combined first.
	check("pendingVideoFlags interception runs before slash-command parsing", (() => {
		const pending = indexOfNeedle(entry, "pendingVideoFlags && !text.startsWith(");
		const slashBlock = indexOfNeedle(entry, 'if (!internalSystem && text.startsWith("/"))');
		return pending > 0 && slashBlock > 0 && pending < slashBlock;
	})());

	const reg = buildCommandRegistry();
	const theme = reg.get("theme");
	check("/theme remains a registered local command for headless persistence", theme?.type === "local");
	check("/director picker offers all three engine choices", source.includes('const labels = ["Nano", "GPT Image 2", "Auto"]'));
	check("/director picker header", source.includes("AI Director · Generation engine"));
	// Exercise the public renderer rather than finding an unrelated shortcut string
	// somewhere in the source file (which masked a stale exact-text expectation).
	const themeRows = renderThemePicker({ names: ["aurora"], current: "aurora", selected: 0 }, 80, getTheme("aurora"), 24).map(stripVTControlCharacters);
	check(
		"/theme picker shows model-style keyboard shortcuts near the title",
		themeRows[0]?.includes("Theme · current: aurora") === true &&
			themeRows.slice(1, 8).some(row => row.includes("↑/↓ move") && row.includes("Enter select") && row.includes("Esc cancel")),
	);
	check("/subtitle picker asks for a source", source.includes("Subtitle · Source"));
	check("/subtitle picker asks for a target language", source.includes("Subtitle · Target language"));
	check("/subtitle picker offers all output modes", source.includes("Soft subtitles") && source.includes("Burn into video") && source.includes("Subtitle files only"));
	check("/subtitle picker offers AI and local translation", source.includes("AI translation") && source.includes("Free local translation"));
	check("/status, /usage and /stats open one shared insights panel", source.includes("openInsights(name as InsightsTab)"));
	// /recap is intentionally NOT interactiveOnly: `/recap closed` reads JSONL
	// offline and is useful in headless after a crash (see recap.ts).
	for (const name of ["vim", "clear", "compact", "loop"]) {
		const cmd = reg.get(name) as { interactiveOnly?: boolean } | undefined;
		check(`/${name} remains registered as interactiveOnly for headless honesty`, cmd?.interactiveOnly === true);
	}

	console.error(`\nsmoke-tui-command-routing: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
