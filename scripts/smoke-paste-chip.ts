// Paste chip behavior test. Imports the REAL decision logic from App.tsx
// (decidePasteChip, shiftPasteChip, shiftPasteChips) instead of replicating
// it, so the test tracks the actual code. Contract (reference-CLI parity):
//   - short pastes (<4 lines AND <200 chars) stay inline: NO chip
//   - large pastes collapse to a one-line "[Pasted text #N ...]" chip
//   - each paste gets its own incrementing #N, multiple chips coexist
//   - the chip span shifts with edits before it and drops when edited into
export {};

import {
	decidePasteChip,
	shiftPasteChip,
	shiftPasteChips,
} from "../src/tui2/shared/App.tsx";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean) {
	if (cond) {
		pass++;
		console.log(`  ok  ${name}`);
	} else {
		fail++;
		console.error(`FAIL  ${name}`);
	}
}

// --- threshold: short pastes stay inline (no chip) ---
check("50-char paste: no chip", decidePasteChip("a".repeat(50), 0, 1) === null);
check("199-char paste: no chip", decidePasteChip("a".repeat(199), 0, 1) === null);
check("3-line paste: no chip", decidePasteChip("a\nb\nc", 0, 1) === null);

// --- threshold: large pastes collapse to a chip ---
const c200 = decidePasteChip("a".repeat(200), 0, 1);
check("200-char paste: chip set", c200 !== null);
check(
	"200-char label is [Pasted text #1 +200 chars]",
	c200?.label === "[Pasted text #1 +200 chars]",
);

const c4 = decidePasteChip("l1\nl2\nl3\nl4", 0, 1);
check("4-line paste: chip set", c4 !== null);
check(
	"4-line label is [Pasted text #1 +3 lines]",
	c4?.label === "[Pasted text #1 +3 lines]",
);
check("4-line span end matches text length", c4?.end === "l1\nl2\nl3\nl4".length);

// --- second paste gets #2, independent of the first ---
const c4Second = decidePasteChip("m1\nm2\nm3\nm4", 20, 2);
check(
	"second paste labeled #2",
	c4Second?.label === "[Pasted text #2 +3 lines]",
);

// --- span/offset correctness at a non-zero insert point ---
const cOff = decidePasteChip("x".repeat(300), 10, 1);
check("chip start honors insert offset", cOff?.start === 10);
check("chip end = start + length", cOff?.end === 310);

// --- shiftPasteChip: edits before the span shift it; edits into it drop it ---
const chip = { start: 10, end: 310, label: "[Pasted text #1 +9 lines]" };
const shifted = shiftPasteChip(chip, 0, 0, 5); // insert 5 chars at pos 0 (before span)
check("edit before span shifts start", shifted?.start === 15);
check("edit before span shifts end", shifted?.end === 315);

const afterEdit = shiftPasteChip(chip, 320, 320, 3); // insert after span
check("edit after span keeps chip unchanged", afterEdit === chip);

const intoEdit = shiftPasteChip(chip, 100, 100, 1); // insert inside span
check("edit inside span drops chip", intoEdit === null);

check("null chip stays null", shiftPasteChip(null, 0, 0, 5) === null);

// --- shiftPasteChips: multiple chips coexist, only the touched one drops ---
const chipA = { start: 10, end: 310, label: "[Pasted text #1 +9 lines]" };
const chipB = { start: 400, end: 500, label: "[Pasted text #2 +2 lines]" };
const bothShifted = shiftPasteChips([chipA, chipB], 0, 0, 5); // insert before both
check("multi-chip: both present after unrelated edit", bothShifted.length === 2);
check("multi-chip: first shifts", bothShifted[0]?.start === 15);
check("multi-chip: second shifts too", bothShifted[1]?.start === 405);

const oneDropped = shiftPasteChips([chipA, chipB], 450, 450, 1); // edit inside chipB only
check(
	"multi-chip: editing into #2 drops only #2, keeps #1",
	oneDropped.length === 1 && oneDropped[0]?.label === chipA.label,
);

console.error(`\nsmoke-paste-chip: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
