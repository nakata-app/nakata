#!/usr/bin/env bun
// Smoke test for src/utils/env.ts: the sienna-ink fork's env shim. This is a
// DISTINCT module from src/utils/envUtils.ts (already covered by
// smoke-env-utils.ts). The shim's isEnvTruthy has a narrower contract: it accepts
// only string | undefined (ink reads terminal-detection vars off it), whereas the
// envUtils version also accepts booleans. Pinning the shim guards the ink-fork
// boundary against drift. Pure logic (the only stateful export, `env`, is just
// process.env and is not worth asserting). 0 coverage before this. Every value
// was captured with a bun probe first. The file is <40 lines, so the earlier
// >=40-line census filter had hidden it; this suite closes that gap. Pure ASCII.
//
// Pins: undefined/empty/whitespace-only are falsy; the truthy token set is
// exactly 1/true/yes/on; matching is case-insensitive and trims surrounding
// space; and 0/false/no plus any unknown token are falsy. The truthy and falsy
// sets are NOT complements (whitespace/unknown are neither a truthy token nor a
// recognised value, so they fall through to false).

import { isEnvTruthy } from "../src/utils/env.ts";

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

function main(): void {
	// ── falsy: absence and emptiness ───────────────────────────────────────────
	check("undefined is falsy", isEnvTruthy(undefined) === false);
	check("empty string is falsy", isEnvTruthy("") === false);
	check("whitespace-only is falsy", isEnvTruthy("   ") === false);

	// ── the truthy token set is exactly 1/true/yes/on ──────────────────────────
	check("'1'/'true'/'yes'/'on' are truthy", ["1", "true", "yes", "on"].every((v) => isEnvTruthy(v)));

	// ── case-insensitive + trimmed ─────────────────────────────────────────────
	check("matching is case-insensitive ('TRUE','On')", isEnvTruthy("TRUE") === true && isEnvTruthy("On") === true);
	check("surrounding space is trimmed (' yes ')", isEnvTruthy(" yes ") === true);

	// ── falsy: recognised negatives and unknown tokens ─────────────────────────
	check("'0'/'false'/'no' are falsy", ["0", "false", "no"].every((v) => isEnvTruthy(v) === false));
	check("an unknown token ('random') is falsy", isEnvTruthy("random") === false);

	console.error(`\nsmoke-env-shim: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
