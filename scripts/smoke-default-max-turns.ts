#!/usr/bin/env bun

import { DEFAULT_MAX_TURNS } from "../src/constants/common.ts";
import { classifyHeadlessStop } from "../src/orchestration/auto-resume.ts";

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

check("engine default max turns is 100", DEFAULT_MAX_TURNS === 100);

const fallback = classifyHeadlessStop({
	exitCode: 1,
	error: "max turns exceeded",
});
check(
	"auto-resume fallback uses the engine default",
	fallback.kind === "max_turns" && fallback.turns === DEFAULT_MAX_TURNS,
);

console.error(`\nsmoke-default-max-turns: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
