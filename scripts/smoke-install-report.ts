#!/usr/bin/env bun

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	installReportPath,
	reportFirstInstall,
} from "../src/license/install-report.ts";

let pass = 0;
let fail = 0;
function check(name: string, condition: boolean): void {
	if (condition) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

const home = mkdtempSync(join(tmpdir(), "nakata-install-report-"));
let calls = 0;
try {
	const first = await reportFirstInstall(
		home,
		{ SVELKA_INSTALL_URL: "https://example.test/install" },
		async () => {
			calls++;
			return new Response('{"ok":true}', { status: 200 });
		},
	);
	check("open-source build suppresses outbound install ping", first === false);
	check("zero outbound HTTP requests made", calls === 0);
	check("installReportPath helper stays defined", installReportPath(home).includes("install-reported"));
} finally {
	rmSync(home, { recursive: true, force: true });
}

console.error(`\nsmoke-install-report: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
