// Smoke tests for src/recap/recap.ts pure functions.
// Covers: shouldRecap, formatRecapCard, RECAP_IDLE_MS, RECAP_RECENT constants.
// Hermetic: no network, no provider call, no filesystem.

import type { AwaySummary } from "../src/recap/recap.ts";
import {
	formatRecapCard,
	RECAP_IDLE_MS,
	RECAP_RECENT,
	shouldRecap,
} from "../src/recap/recap.ts";

let passed = 0;
let failed = 0;

function check(label: string, got: unknown, expected: unknown): void {
	if (JSON.stringify(got) === JSON.stringify(expected)) {
		console.log(`  ok  ${label}`);
		passed++;
	} else {
		console.error(`  FAIL ${label}`);
		console.error(`       got:      ${JSON.stringify(got)}`);
		console.error(`       expected: ${JSON.stringify(expected)}`);
		failed++;
	}
}

function ok(label: string, cond: boolean): void {
	check(label, cond, true);
}

// ── 1. Constants ──────────────────────────────────────────────────────────────
ok("RECAP_IDLE_MS: 10 minutes", RECAP_IDLE_MS === 10 * 60 * 1000);
ok("RECAP_RECENT: positive integer", Number.isInteger(RECAP_RECENT) && RECAP_RECENT > 0);

// ── 2. shouldRecap ────────────────────────────────────────────────────────────
// Exactly at threshold: should fire
ok("shouldRecap: exactly at idleMs", shouldRecap(0, RECAP_IDLE_MS, RECAP_IDLE_MS));

// One ms before threshold: should NOT fire
ok("shouldRecap: 1ms before threshold", !shouldRecap(0, RECAP_IDLE_MS - 1, RECAP_IDLE_MS));

// Well past threshold: should fire
ok("shouldRecap: well past threshold", shouldRecap(1000, 1000 + RECAP_IDLE_MS + 1, RECAP_IDLE_MS));

// Custom idle threshold (e.g. 10s)
ok("shouldRecap: custom 10s threshold - elapsed 10s", shouldRecap(0, 10_000, 10_000));
ok("shouldRecap: custom 10s threshold - elapsed 9s", !shouldRecap(0, 9_000, 10_000));

// Zero elapsed (just became active): never fires
ok("shouldRecap: zero elapsed", !shouldRecap(5000, 5000, RECAP_IDLE_MS));

// Negative elapsed (clock went backwards): should not fire
ok("shouldRecap: negative elapsed", !shouldRecap(10000, 5000, RECAP_IDLE_MS));

// Default idleMs parameter uses RECAP_IDLE_MS
ok("shouldRecap: default idleMs - not ready", !shouldRecap(0, RECAP_IDLE_MS - 1));
ok("shouldRecap: default idleMs - ready", shouldRecap(0, RECAP_IDLE_MS));

// ── 3. formatRecapCard ────────────────────────────────────────────────────────
const base: AwaySummary = {
	summary: "Working on auth bug. Bug fixed. Deploy next.",
	lastUser: "Can you fix the auth timeout?",
	messageCount: 12,
};

const card = formatRecapCard(base);

// Recap style: a "※ recap:" header line followed by the summary body.
ok("formatRecapCard: contains summary", card.includes(base.summary));
ok("formatRecapCard: has the ※ recap header", card.startsWith("※ recap:\n"));
ok("formatRecapCard: summary on the line after the header", card.split("\n")[1] === base.summary);
ok("formatRecapCard: no divider", !card.includes("────"));
ok("formatRecapCard: no quoted last message", !card.includes("> "));
ok("formatRecapCard: no raw count", !/\(\d+\)/.test(card));

// ── 4. formatRecapCard line cap ───────────────────────────────────────────────
const chatty: AwaySummary = {
	summary: Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n"),
	lastUser: null,
	messageCount: 20,
};
const capped = formatRecapCard(chatty);
// RECAP_MAX_LINES is 6 non-blank lines (two numbered section titles + up to
// 2 bullets each), so header + 6 body lines = 7 lines.
ok("formatRecapCard: caps body at 6 lines", capped.split("\n").length === 7);
ok("formatRecapCard: keeps the first 6 body lines", capped.endsWith("line 6"));

// ── summary ───────────────────────────────────────────────────────────────────
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
