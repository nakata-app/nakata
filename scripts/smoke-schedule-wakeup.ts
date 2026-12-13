#!/usr/bin/env bun

// Smoke test: ScheduleWakeup tool + wakeup-store. Hermetic, no network, no TUI.
// Tests: tool validation, store read/write/consume/clear, clamp bounds.

import {
	clearWakeup,
	consumeWakeup,
	peekWakeup,
	scheduleWakeup,
} from "../src/tasks/wakeup-store.ts";
import { scheduleWakeupTool } from "../src/tools/schedule-wakeup.ts";
import type { ToolContext } from "../src/tools/types.ts";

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

const ctx: ToolContext = { cwd: "/tmp", env: {}, readFileState: new Map() };

async function call(input: Record<string, unknown>): Promise<{ c: string; err: boolean }> {
	const r = await scheduleWakeupTool.execute(input, ctx);
	return { c: typeof r.content === "string" ? r.content : "", err: Boolean(r.isError) };
}

async function main(): Promise<void> {
	// ── store direct tests ─────────────────────────────────────────────────────

	check("initially no wakeup pending", peekWakeup() === null);

	scheduleWakeup({ delayMs: 5000, prompt: "p1", reason: "r1" });
	check("peekWakeup returns pending after schedule", peekWakeup()?.prompt === "p1");

	const consumed = consumeWakeup();
	check("consumeWakeup returns the spec", consumed?.prompt === "p1" && consumed.delayMs === 5000);
	check("consumeWakeup clears the store", peekWakeup() === null);
	check("second consumeWakeup returns null", consumeWakeup() === null);

	scheduleWakeup({ delayMs: 9000, prompt: "p2", reason: "r2" });
	clearWakeup();
	check("clearWakeup empties the store", peekWakeup() === null);

	// last-write-wins
	scheduleWakeup({ delayMs: 1000, prompt: "first", reason: "r" });
	scheduleWakeup({ delayMs: 2000, prompt: "second", reason: "r" });
	check("last-write-wins: second overwrites first", peekWakeup()?.prompt === "second");
	clearWakeup();

	// scheduledAt stamp + reason carry: scheduleWakeup records Date.now() so /loop
	// can compute the fire time (scheduledAt + delayMs). The consume test above
	// checked only prompt and delayMs; pin that a now-bounded timestamp is stamped
	// and that `reason` (shown in the /loop status line) survives schedule, peek,
	// and consume unchanged. A regression dropping either field breaks loop pacing
	// or the status display with no test failing.
	{
		const before = Date.now();
		scheduleWakeup({ delayMs: 3000, prompt: "px", reason: "because" });
		const after = Date.now();
		const p = peekWakeup();
		check("scheduleWakeup stamps a now-bounded scheduledAt", typeof p?.scheduledAt === "number" && (p?.scheduledAt ?? 0) >= before && (p?.scheduledAt ?? 0) <= after);
		check("scheduleWakeup carries the reason field through peek", p?.reason === "because");
		const c = consumeWakeup();
		check("consumeWakeup returns the same scheduledAt + reason that was stamped", c?.scheduledAt === p?.scheduledAt && c?.reason === "because");
		clearWakeup();
	}

	// ── tool validation ────────────────────────────────────────────────────────

	check("missing delaySeconds errors", (await call({ prompt: "p", reason: "r" })).err);
	check("missing prompt errors", (await call({ delaySeconds: 120, reason: "r" })).err);
	check("missing reason errors", (await call({ delaySeconds: 120, prompt: "p" })).err);
	check("empty prompt errors", (await call({ delaySeconds: 120, prompt: "", reason: "r" })).err);
	check("empty reason errors", (await call({ delaySeconds: 120, prompt: "p", reason: "" })).err);
	check("non-finite delaySeconds errors", (await call({ delaySeconds: Number.NaN, prompt: "p", reason: "r" })).err);
	check("negative delaySeconds errors", (await call({ delaySeconds: -1, prompt: "p", reason: "r" })).err);

	// ── clamp bounds ────────────────────────────────────────────────────────────

	// delaySeconds below min (60) should clamp to 60
	{
		clearWakeup();
		const r = await call({ delaySeconds: 10, prompt: "p", reason: "r" });
		check("below-min clamped: no error", !r.err);
		const w = consumeWakeup();
		check("below-min clamped to 60s (60000ms)", w?.delayMs === 60_000);
	}

	// delaySeconds above max (3600) should clamp to 3600
	{
		clearWakeup();
		const r = await call({ delaySeconds: 9999, prompt: "p", reason: "r" });
		check("above-max clamped: no error", !r.err);
		const w = consumeWakeup();
		check("above-max clamped to 3600s (3600000ms)", w?.delayMs === 3_600_000);
	}

	// in-range value passes through
	{
		clearWakeup();
		const r = await call({ delaySeconds: 270, prompt: "continue", reason: "watching CI" });
		check("in-range value: no error", !r.err);
		const w = consumeWakeup();
		check("in-range value: delayMs = 270000", w?.delayMs === 270_000);
		check("in-range value: prompt stored", w?.prompt === "continue");
		check("in-range value: reason stored", w?.reason === "watching CI");
	}

	// tool output mentions the delay and reason
	{
		clearWakeup();
		const r = await call({ delaySeconds: 300, prompt: "p", reason: "waiting for deploy" });
		check("tool output includes delay seconds", r.c.includes("300s"));
		check("tool output includes reason", r.c.includes("waiting for deploy"));
		// The "Next prompt:" preview echoes the prompt up to 100 chars verbatim, and
		// appends "..." only past that. Unlike the recap card (which caps the TOTAL at
		// 100 via slice(0,97)+"..."), here the cap is the BODY: slice(0,100)+"...".
		check("tool output echoes a short prompt verbatim (no ellipsis)", r.c.includes("Next prompt: p") && !r.c.includes("..."));
		clearWakeup();
	}
	// a >100-char prompt is clipped to 100 chars + ellipsis in the preview
	{
		clearWakeup();
		const r = await call({ delaySeconds: 300, prompt: "q".repeat(101), reason: "r" });
		check("tool output clips a >100-char prompt to 100 chars + ellipsis", r.c.includes(`Next prompt: ${"q".repeat(100)}...`) && !r.c.includes("q".repeat(101)));
		clearWakeup();
	}
	// a clamped delay surfaces the "(clamped from Ns)" note in the output string
	// (the delayMs clamp is asserted above; this pins the user-facing note too)
	{
		clearWakeup();
		const r = await call({ delaySeconds: 5, prompt: "p", reason: "r" });
		check("tool output notes the clamp source when the delay is clamped", r.c.includes("60s") && r.c.includes("(clamped from 5s)"));
		clearWakeup();
	}

	console.error(`\nsmoke-schedule-wakeup: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
