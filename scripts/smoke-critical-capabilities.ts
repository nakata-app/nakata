#!/usr/bin/env bun
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

let pass = 0;
let fail = 0;
const root = join(import.meta.dir, "..");
function check(name: string, cond: boolean): void {
	if (cond) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
}
function source(path: string): string {
	const file = join(root, path);
	return existsSync(file) ? readFileSync(file, "utf8") : "";
}

// The guarantee lives in the steering policy; the finalize half of the agent
// loop must actually use it (import + at least one use) and the engine must
// route no-tool turns through it, not merely keep the text somewhere.
const engine = source("src/agent/engine.ts");
const finalize = source("src/agent/turn-finalize.ts");
const steer = source("src/agent/steer-policy.ts");
check(
	"progress prose cannot terminate unfinished work",
	steer.includes("A progress sentence never ends the turn.") &&
		(finalize.match(/\bSTEER_CONTINUE\b/g)?.length ?? 0) >= 2 &&
		engine.includes("yield* finalizeTurn("),
);

console.error(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
