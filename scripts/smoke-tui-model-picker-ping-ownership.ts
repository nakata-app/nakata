#!/usr/bin/env bun
// Structural regression guard for the model-picker live-ping "same target,
// two calls" stale-result gap (reliability hardening pass, gap 2).
//
// runModelPickTest()'s `testFor` field pins which MODEL a ping's result
// belongs to, but does not distinguish two SEPARATE calls made for the SAME
// model id (e.g. user presses `t`, arrows away and back within the 15s
// window, presses `t` again on the same model): both calls pass an identical
// `testFor === id` check, so an older call's slow reply could still land
// after a newer call's and clobber it with stale data. The fix adds a
// monotonic `modelPickTestSeq` counter; each call captures its own `seq` and
// `finish()` only applies a result if it is still the LATEST call issued.
//
// This closure lives inside src/tui2/model-controller.ts's
// createModelController() and is not independently exported, so (matching the
// established convention for smoke-tui-exit-cleanup.ts /
// smoke-tui-whatsapp-pairing-ownership.ts) this is a source-structural check:
// it proves the sequence-counter machinery is present and wired into the exact
// guard that matters, not a live simulation.

import { readFileSync } from "node:fs";
import { join } from "node:path";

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
	const src = readFileSync(join(process.cwd(), "src", "tui2", "model-controller.ts"), "utf8");

	check("modelPickTestSeq counter declared", /let modelPickTestSeq = 0/.test(src));

	// runModelPing shared core must capture its own seq from an increment.
	const runFnMatch = src.match(
		/const runModelPing = \([\s\S]*?\): void => \{[\s\S]*?\n\t\};/,
	);
	check("runModelPing() shared core function found", !!runFnMatch);
	const runFn = runFnMatch?.[0] ?? "";
	check("runModelPing() captures its own call sequence number", /const seq = \+\+modelPickTestSeq;/.test(runFn));

	// finish() must reject a result whose seq no longer matches the counter,
	// in addition to (not instead of) the target view's testFor identity check.
	const finishMatch = runFn.match(/const finish = \(text: string\) => \{[\s\S]*?\n\t\t\};/);
	check("finish() callback found inside runModelPing()", !!finishMatch);
	const finish = finishMatch?.[0] ?? "";
	check(
		"finish() still checks current.testFor identity",
		/if \(!current \|\| current\.testFor !== id\) return;/.test(finish),
	);
	check("finish() rejects a stale call by sequence number", /if \(seq !== modelPickTestSeq\) return;/.test(finish));

	// Both picker and Models panel entrypoints must delegate to runModelPing.
	check(
		"runModelPickTest() delegates to runModelPing(id, () => deps.getModelPicker())",
		/const runModelPickTest = \(id: string\): void => \{\s*runModelPing\(id, \(\) => deps\.getModelPicker\(\)\);\s*\};/.test(src),
	);
	check(
		"runPanelModelTest() delegates to runModelPing()",
		/const runPanelModelTest = \(id: string\): void => \{\s*runModelPing\(id, [\s\S]*?getModelPanel[\s\S]*?\);\s*\};/.test(src),
	);

	// The seq check must come from the SAME counter runModelPing increments
	// (not a second, disconnected counter) — require exactly 3 references (declare + increment + compare).
	const declCount = (src.match(/modelPickTestSeq/g) ?? []).length;
	check("modelPickTestSeq referenced consistently (declare + increment + compare)", declCount === 3);

	console.error(`\nsmoke-tui-model-picker-ping-ownership: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
