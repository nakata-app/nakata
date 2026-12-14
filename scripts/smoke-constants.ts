#!/usr/bin/env bun
// Smoke test for src/constants/common.ts + src/constants/xml.ts: the date helpers
// that feed the system prompt's date-aware branch, plus the lone XML tag constant.
// Pure (no network/model). 0 coverage before this. Pins the contracts:
// getLocalISODate honors SVELKA_OVERRIDE_DATE, else returns the LOCAL date as zero-padded
// YYYY-MM-DD; getSessionStartDate caches the first value for the whole process so
// it stays stable even if the override later changes; TICK_TAG is "tick".

import { getLocalISODate, getSessionStartDate } from "../src/constants/common.ts";
import { TICK_TAG } from "../src/constants/xml.ts";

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

const origSvelka = process.env.SVELKA_OVERRIDE_DATE;

function main(): void {
	// ── getLocalISODate: override precedence ─────────────────────────────────────
	delete process.env.SVELKA_OVERRIDE_DATE;

	process.env.SVELKA_OVERRIDE_DATE = "2001-02-03";
	check("SVELKA_OVERRIDE_DATE is honored", getLocalISODate() === "2001-02-03");

	// ── getLocalISODate: real local date, zero-padded YYYY-MM-DD ──────────────────
	delete process.env.SVELKA_OVERRIDE_DATE;
	const real = getLocalISODate();
	check("real local date matches YYYY-MM-DD shape", /^\d{4}-\d{2}-\d{2}$/.test(real));
	// Recompute with the same local-Date logic the function uses.
	const now = new Date();
	const expected = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
	check("real local date equals an independent local recomputation", real === expected);
	check("month/day are zero-padded to 2 digits", real.split("-")[1].length === 2 && real.split("-")[2].length === 2);

	// ── getSessionStartDate: first value is cached for the whole process ─────────
	// Set the override BEFORE the first call so the cache captures a known value.
	process.env.SVELKA_OVERRIDE_DATE = "2020-06-15";
	const first = getSessionStartDate();
	check("getSessionStartDate returns the override on first call", first === "2020-06-15");
	// Change the override AFTER the cache is warm; the cached value must not move.
	process.env.SVELKA_OVERRIDE_DATE = "2099-12-31";
	check("getSessionStartDate ignores a post-cache override change (cached)", getSessionStartDate() === "2020-06-15");
	check("getSessionStartDate is stable across repeated calls", getSessionStartDate() === first);

	// ── xml.ts: the single exported tag constant ─────────────────────────────────
	check("TICK_TAG is 'tick'", TICK_TAG === "tick");

	// Restore env so we don't leak overrides to anything sharing the process.
	if (origSvelka === undefined) delete process.env.SVELKA_OVERRIDE_DATE;
	else process.env.SVELKA_OVERRIDE_DATE = origSvelka;

	console.error(`\nsmoke-constants: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
