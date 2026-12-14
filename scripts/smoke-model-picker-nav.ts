#!/usr/bin/env bun
import { modelCatalog } from "../src/provider/index.ts";
// Locks the model-picker highlight movement (movePickerIndex) + the window it
// produces (computePickerWindow). Regression guard for the bug where /model
// could not scroll up to row 0, so the first group (DeepSeek, incl. V4 Pro)
// never appeared. Pure logic, no terminal.
import { computePickerWindow, movePickerIndex } from "../src/tui2/shared/App.tsx";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean) {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

const models = modelCatalog();
const n = models.length;

// ── the catalog actually contains DeepSeek V4 Pro at the very top ────────────
check("catalog is non-empty", n > 0);
check("deepseek-v4-pro is present in the catalog", models.includes("deepseek-v4-pro"));
check("deepseek-v4-pro is row 0 (first group)", models.indexOf("deepseek-v4-pro") === 0);

// ── movePickerIndex: relative steps clamp to [0, n-1] ────────────────────────
check("step -1 from 0 stays at 0 (cannot go negative)", movePickerIndex(0, n, -1) === 0);
check("step +1 from 0 goes to 1", movePickerIndex(0, n, 1) === 1);
check("step +1 from last stays at last", movePickerIndex(n - 1, n, 1) === n - 1);
check("PageUp (-10) from 5 clamps to 0", movePickerIndex(5, n, -10) === 0);
check("PageDown (+10) never exceeds last", movePickerIndex(n - 1, n, 10) === n - 1);
check("home jumps to 0", movePickerIndex(20, n, "home") === 0);
check("end jumps to last", movePickerIndex(0, n, "end") === n - 1);
check("empty list is safe (returns 0)", movePickerIndex(3, 0, -1) === 0);

// ── the critical path: starting from the LAST row, repeated up-steps must be
//    able to reach row 0 (this is exactly what surfaces DeepSeek V4 Pro) ──────
let idx = n - 1;
for (let i = 0; i < n + 5; i++) idx = movePickerIndex(idx, n, -1);
check("repeated up-steps from the bottom reach row 0", idx === 0);

// ── and once at row 0, the render window must include row 0 (Pro visible) ────
for (const rows of [24, 40, 12, undefined]) {
	const w = computePickerWindow(rows, models, 0);
	check(`rows=${rows}: window at sel=0 includes row 0 (Pro shown)`, w.start === 0 && w.end > 0);
}

// ── one Home keypress from anywhere lands on a window that shows Pro ──────────
{
	const home = movePickerIndex(30, n, "home");
	const w = computePickerWindow(24, models, home);
	check("Home -> window shows row 0", home === 0 && w.start === 0);
}

console.error(`\nsmoke-model-picker-nav: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
