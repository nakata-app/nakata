#!/usr/bin/env bun

// Smoke test: the 5 tool-parity tools (VerifyPlanExecution, REPL,
// PushNotification, Monitor, ToolSearch). Deterministic: REPL/Monitor run tiny
// local commands, PushNotification is checked on its input-validation + platform
// branches, ToolSearch uses an injected catalog. No network, no model.

import { monitorTool } from "../src/tools/monitor.ts";
import { pushNotificationTool } from "../src/tools/push-notification.ts";
import { replTool } from "../src/tools/repl.ts";
import { toolSearchTool } from "../src/tools/tool-search.ts";
import type { ToolContext } from "../src/tools/types.ts";
import { verifyPlanExecutionTool } from "../src/tools/verify-plan-execution.ts";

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

function baseCtx(): ToolContext {
	return { cwd: "/tmp", env: {}, readFileState: new Map() };
}

async function main(): Promise<void> {
	// ── T1 VerifyPlanExecution ──────────────────────────────────────────────
	{
		const r = await verifyPlanExecutionTool.execute(
			{ successes: ["a", "b"], failures: [] },
			baseCtx(),
		);
		check("Verify: all-success reports verified X/X", !r.isError && r.content.includes("Plan verified") && r.content.includes("2/2"));
	}
	{
		const r = await verifyPlanExecutionTool.execute(
			{ successes: ["a"], failures: ["b"], notes: "n" },
			baseCtx(),
		);
		check("Verify: partial lists remaining + notes", !r.isError && r.content.includes("Partial success") && r.content.includes("1/2") && r.content.includes("- b") && r.content.includes("Notes: n"));
	}
	{
		const r = await verifyPlanExecutionTool.execute({ successes: [], failures: [] }, baseCtx());
		check("Verify: empty both errors", Boolean(r.isError));
	}

	// ── T2 REPL ─────────────────────────────────────────────────────────────
	{
		const r = await replTool.execute({ code: "console.log(1 + 1)" }, baseCtx());
		check("REPL js: 1+1 -> 2", !r.isError && r.content.trim() === "2");
	}
	{
		const r = await replTool.execute({ code: "const x: number = 21; console.log(x * 2)", language: "ts" }, baseCtx());
		check("REPL ts: typed snippet -> 42", !r.isError && r.content.trim() === "42");
	}
	{
		const r = await replTool.execute({ code: "echo hi-from-sh", language: "sh" }, baseCtx());
		check("REPL sh: echo -> hi-from-sh", !r.isError && r.content.trim() === "hi-from-sh");
	}
	{
		const r = await replTool.execute({ code: "   " }, baseCtx());
		check("REPL: empty code errors", Boolean(r.isError));
	}
	{
		const r = await replTool.execute({ code: "while true; do :; done", language: "sh", timeout: 600 }, baseCtx());
		check("REPL: infinite loop times out", Boolean(r.isError) && /timed out/i.test(r.content));
	}
	{
		const r = await replTool.execute({ code: "process.exit(3)" }, baseCtx());
		check("REPL: nonzero exit is an error", Boolean(r.isError) && r.content.includes("Exit code 3"));
	}
	{
		let eventLoopAdvanced = false;
		const timer = setTimeout(() => {
			eventLoopAdvanced = true;
		}, 20);
		await replTool.execute(
			{ code: "sleep 0.15", language: "sh", timeout: 1_000 },
			baseCtx(),
		);
		clearTimeout(timer);
		check("REPL: command execution does not block the TUI event loop", eventLoopAdvanced);
	}

	// ── T3 PushNotification ─────────────────────────────────────────────────
	{
		const r = await pushNotificationTool.execute({ title: "", body: "b" }, baseCtx());
		check("Push: empty title errors", Boolean(r.isError));
	}
	{
		const r = await pushNotificationTool.execute({ title: "t", body: "" }, baseCtx());
		check("Push: empty body errors", Boolean(r.isError));
	}
	{
		const r = await pushNotificationTool.execute({ title: "Svelka", body: "test note", sound: false }, baseCtx());
		if (process.platform === "darwin") {
			check(
				"Push (darwin): notification attempt is non-fatal",
				!r.isError && /Notification (sent|not sent)/.test(r.content),
			);
		} else {
			check("Push (non-darwin): bell fallback, no error", !r.isError && r.content.toLowerCase().includes("not supported"));
		}
	}

	// ── T4 Monitor ──────────────────────────────────────────────────────────
	{
		const r = await monitorTool.execute({ command: "echo stable", maxRuns: 1 }, baseCtx());
		check("Monitor: maxRuns 1 echo, 1 run", !r.isError && r.content.includes("[Run 1] stable") && r.content.includes("1 runs"));
	}
	{
		const r = await monitorTool.execute({ command: "echo x", intervalSeconds: 0 }, baseCtx());
		check("Monitor: intervalSeconds 0 errors", Boolean(r.isError));
	}
	{
		const r = await monitorTool.execute({ command: "echo x", maxRuns: 21 }, baseCtx());
		check("Monitor: maxRuns 21 errors", Boolean(r.isError));
	}
	{
		const r = await monitorTool.execute({ command: "", maxRuns: 1 }, baseCtx());
		check("Monitor: empty command errors", Boolean(r.isError));
	}
	{
		const r = await monitorTool.execute({ command: "echo found-it", maxRuns: 3, stopWhen: "found-it", intervalSeconds: 1 }, baseCtx());
		check("Monitor: stopWhen ends early", !r.isError && r.content.includes("stopped early") && r.content.includes("1 runs"));
	}
	{
		let eventLoopAdvanced = false;
		const timer = setTimeout(() => {
			eventLoopAdvanced = true;
		}, 20);
		await monitorTool.execute(
			{ command: "echo stable", maxRuns: 2, intervalSeconds: 1 },
			baseCtx(),
		);
		clearTimeout(timer);
		check("Monitor: polling does not block the TUI event loop", eventLoopAdvanced);
	}

	// ── T5 ToolSearch ───────────────────────────────────────────────────────
	{
		const ctx = baseCtx();
		ctx.toolCatalog = [
			{ name: "Bash", description: "Run a shell command" },
			{ name: "Read", description: "Read a file from disk" },
		];
		const r = await toolSearchTool.execute({ query: "bash" }, ctx);
		check("ToolSearch: query 'bash' -> Bash", !r.isError && r.content.includes("Bash") && !r.content.includes("Read"));
	}
	{
		const ctx = baseCtx();
		ctx.toolCatalog = [{ name: "Bash", description: "Run a shell command" }];
		const r = await toolSearchTool.execute({ query: "" }, ctx);
		check("ToolSearch: empty query lists all", !r.isError && r.content.includes("1 tools") && r.content.includes("Bash"));
	}
	{
		const ctx = baseCtx();
		ctx.toolCatalog = [{ name: "Bash", description: "Run a shell command" }];
		const r = await toolSearchTool.execute({ query: "xyznotexist" }, ctx);
		check("ToolSearch: no match -> message + full list", !r.isError && r.content.includes("No tools matched") && r.content.includes("Bash"));
	}
	{
		const r = await toolSearchTool.execute({ query: "x" }, baseCtx());
		check("ToolSearch: no catalog errors", Boolean(r.isError));
	}
	{
		// The filter matches over name OR description. Every prior case matched via
		// the name ("bash" -> "Bash"); a query that lives ONLY in a description
		// proves the description side of the OR is actually consulted.
		const ctx = baseCtx();
		ctx.toolCatalog = [
			{ name: "Bash", description: "Run a shell command" },
			{ name: "Read", description: "Read a file from disk" },
		];
		const r = await toolSearchTool.execute({ query: "shell" }, ctx);
		check("ToolSearch: matches a query found only in the description", !r.isError && r.content.includes("Bash") && !r.content.includes("Read"));
	}
	{
		// Display formatting: a description is whitespace-collapsed (newlines, tabs
		// and runs of spaces become a single space, then trimmed) before rendering.
		const ctx = baseCtx();
		ctx.toolCatalog = [{ name: "Multi", description: "alpha\n\n  beta\tgamma" }];
		const r = await toolSearchTool.execute({ query: "multi" }, ctx);
		check("ToolSearch: collapses whitespace in the rendered description", !r.isError && r.content.includes("Multi: alpha beta gamma"));
	}
	{
		// Truncation boundary: a description is shown verbatim up to DESC_CAP (100)
		// chars; longer ones are clipped to the first 100 chars plus an ellipsis
		// (the cap is on the body, so the suffix runs past 100). Neither the cap nor
		// the `> DESC_CAP` predicate was exercised before.
		const cap = baseCtx();
		cap.toolCatalog = [{ name: "Cap", description: "z".repeat(100) }];
		const rCap = await toolSearchTool.execute({ query: "cap" }, cap);
		check("ToolSearch: a 100-char description renders verbatim (no ellipsis)", !rCap.isError && rCap.content.includes("z".repeat(100)) && !rCap.content.includes("..."));
		const over = baseCtx();
		over.toolCatalog = [{ name: "Over", description: "z".repeat(101) }];
		const rOver = await toolSearchTool.execute({ query: "over" }, over);
		check("ToolSearch: a >100-char description is clipped to 100 chars + ellipsis", !rOver.isError && rOver.content.includes(`${"z".repeat(100)}...`) && !rOver.content.includes("z".repeat(101)));
	}

	console.error(`\nsmoke-tool-parity: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
