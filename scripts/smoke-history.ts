#!/usr/bin/env bun
// Smoke test: persisted prompt history (src/tui2/shared/history.ts). Uses a temp HOME so
// the real ~/.svelka/history is never touched.

import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendHistory, loadHistory } from "../src/tui2/shared/history.ts";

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
	const home = mkdtempSync(join(tmpdir(), "svelka-hist-"));
	try {
		check("missing file -> empty history", loadHistory(home).length === 0);

		appendHistory("first", home);
		appendHistory("second", home);
		check("append + load round-trips in order (oldest first)", JSON.stringify(loadHistory(home)) === JSON.stringify(["first", "second"]));

		appendHistory("second", home); // consecutive dup
		check("consecutive duplicate is skipped", loadHistory(home).length === 2);

		appendHistory("", home);
		appendHistory("   ", home);
		check("empty / whitespace-only is skipped", loadHistory(home).length === 2);

		appendHistory("first", home); // non-consecutive dup is kept
		check("non-consecutive repeat is kept", JSON.stringify(loadHistory(home)) === JSON.stringify(["first", "second", "first"]));

		const path = join(home, ".svelka", "history");
		check("history file is written 0600 (owner-only)", (statSync(path).mode & 0o777) === 0o600);

		// cap: a 1001-line file + one append must collapse to the last 1000.
		mkdirSync(join(home, ".svelka"), { recursive: true });
		const big = Array.from({ length: 1001 }, (_, i) => `line${i}`).join("\n");
		writeFileSync(path, `${big}\n`);
		appendHistory("newest", home);
		const capped = loadHistory(home);
		check("history is capped to the most recent 1000 entries", capped.length === 1000 && capped[capped.length - 1] === "newest");
	} finally {
		rmSync(home, { recursive: true, force: true });
	}

	console.error(`\nsmoke-history: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
