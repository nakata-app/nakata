#!/usr/bin/env bun
// Smoke test for src/session/usage.ts: the per-session token meter stored next to
// the transcript as <id>.usage.json. 0 coverage before this. Pure filesystem logic
// (the `home` arg is injectable, so every case runs under a throwaway temp home and
// never touches the real session store). Pins the contracts:
// loadUsage returns all-zeros for a missing OR corrupt file and defaults missing
// fields; addUsage SUMS input/output, INCREMENTS turns by exactly 1 per call, and
// OVERWRITES context with the latest delta (falling back to the prior value when a
// turn reports none, since context is live occupancy, not a running total).

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectDir } from "../src/session/store.ts";
import { addUsage, loadContextTokens, loadUsage } from "../src/session/usage.ts";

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

const CWD = "/tmp/svk-usage-fake-project";
const ID = "00000000-0000-4000-8000-000000000001";

// A temp home whose project dir does NOT exist yet (for the missing-file path).
function bareHome(): string {
	return mkdtempSync(join(tmpdir(), "svk-usage-"));
}
// A temp home with the project dir pre-created for direct fixture writes.
function readyHome(): string {
	const h = bareHome();
	mkdirSync(projectDir(CWD, h), { recursive: true });
	return h;
}
function usagePath(home: string): string {
	return join(projectDir(CWD, home), `${ID}.usage.json`);
}

function main(): void {
	// ── loadUsage: missing file → all zeros ──────────────────────────────────────
	{
		const u = loadUsage(CWD, ID, bareHome());
		check("missing usage file loads as all-zeros", u.input === 0 && u.output === 0 && u.turns === 0 && u.context === 0);
	}

	// ── addUsage: first write records totals + turns=1 + context ─────────────────
	const h = readyHome();
	{
		addUsage(CWD, ID, { input: 100, output: 50, context: 80 }, h);
		const u = loadUsage(CWD, ID, h);
		check("first addUsage records input", u.input === 100);
		check("first addUsage records output", u.output === 50);
		check("first addUsage sets turns to 1", u.turns === 1);
		check("first addUsage records context", u.context === 80);
	}

	// ── addUsage: input/output SUM, turns increment, context OVERWRITES ──────────
	{
		addUsage(CWD, ID, { input: 30, output: 20, context: 90 }, h);
		const u = loadUsage(CWD, ID, h);
		check("input accumulates (100+30=130)", u.input === 130);
		check("output accumulates (50+20=70)", u.output === 70);
		check("turns increments to 2", u.turns === 2);
		check("context is overwritten with the latest (90, not summed)", u.context === 90);
	}

	// ── addUsage: a turn with no context keeps the prior context ─────────────────
	{
		addUsage(CWD, ID, { input: 5, output: 5 }, h);
		const u = loadUsage(CWD, ID, h);
		check("input keeps accumulating (130+5=135)", u.input === 135);
		check("turns increments to 3", u.turns === 3);
		check("context falls back to the prior value when a turn reports none", u.context === 90);
	}

	// ── addUsage: an explicit context of 0 OVERWRITES (nullish ??, not falsy ||) ──
	{
		// The fallback is `delta.context ?? cur.context`: a turn that genuinely
		// reports an empty context (0) must record 0, NOT fall back to the prior 90.
		// The undefined-context case above passes under BOTH `??` and `||`; this is
		// the case that distinguishes them, so a regression to `||` (where 0 is falsy
		// and would keep 90) fails here.
		addUsage(CWD, ID, { input: 1, output: 1, context: 0 }, h);
		const u = loadUsage(CWD, ID, h);
		check("an explicit context of 0 overwrites the prior value (nullish, not falsy)", u.context === 0);
		check("turns still increments on a zero-context turn (3 -> 4)", u.turns === 4);
	}

	// ── addUsage: missing project dir is created before the durable write ─────────
	{
		// Usage data must not be silently lost when the session directory has not
		// been created yet. addUsage creates the parent and persists the first delta.
		const hb = bareHome();
		addUsage(CWD, ID, { input: 5, output: 5, context: 5 }, hb);
		const u = loadUsage(CWD, ID, hb);
		check("addUsage creates a missing project dir and persists usage", u.input === 5 && u.output === 5 && u.turns === 1 && u.context === 5);
	}

	// ── loadUsage: corrupt JSON → all zeros (resilient, no throw) ─────────────────
	{
		const hc = readyHome();
		writeFileSync(usagePath(hc), "{ this is not json");
		const u = loadUsage(CWD, ID, hc);
		check("corrupt usage JSON loads as all-zeros", u.input === 0 && u.output === 0 && u.turns === 0 && u.context === 0);
	}

	// ── loadUsage: partial JSON → missing fields default to 0 ────────────────────
	{
		const hp = readyHome();
		writeFileSync(usagePath(hp), JSON.stringify({ input: 7 }));
		const u = loadUsage(CWD, ID, hp);
		check("partial JSON keeps the present field", u.input === 7);
		check("partial JSON defaults the missing fields to 0", u.output === 0 && u.turns === 0 && u.context === 0);
	}

	// ── loadContextTokens: feeds compaction the REAL persisted context size, keyed by
	//    the transcript path, so a resumed session does not compact on the char estimate.
	{
		const hp = readyHome();
		const jsonl = join(projectDir(CWD, hp), `${ID}.jsonl`);
		check("loadContextTokens: 0 when no usage sidecar (estimate fallback)", loadContextTokens(jsonl) === 0);
		writeFileSync(usagePath(hp), JSON.stringify({ input: 999, output: 5, context: 42000 }));
		check("loadContextTokens: returns the persisted real context size", loadContextTokens(jsonl) === 42000);
		writeFileSync(usagePath(hp), JSON.stringify({ input: 999, context: 0 }));
		check("loadContextTokens: context 0 treated as unknown (-> estimate)", loadContextTokens(jsonl) === 0);
	}

	console.error(`\nsmoke-session-usage: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
