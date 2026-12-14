#!/usr/bin/env bun
// Smoke tests for src/commands/builtin/ide.ts
// Hermetic: PATH is forced to a nonexistent dir so the editor lookup ALWAYS fails and
// the test can NEVER launch a real GUI editor (Cursor/VS Code/Zed/Windsurf). Before this
// guard, the old "(none on PATH in test env)" assumption was false on a machine with
// `code` installed, so running the suite actually opened VS Code.

import { ideCommand } from "../src/commands/builtin/ide.ts";

// Must run before any ideCommand.execute(): execFileNoThrow resolves editors via PATH,
// so a bogus PATH makes every editor spawn fail -> deterministic no-editor fallback.
process.env.PATH = "/nonexistent-svelka-ide-test-path";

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

const FAKE_CTX = {
	cwd: "/home/test/project",
	sessionId: "12345678-1234-4234-8234-cafe00000004",
	sessionPath: "/tmp/sess.jsonl",
	model: "test",
	settings: {},
	toolNames: [] as string[],
	commands: [] as { name: string; description: string; type: "prompt" | "local" | "jsx" }[],
};

// metadata
check("name: ide",              ideCommand.name === "ide");
check("type: local",            ideCommand.type === "local");
check("description non-empty",  ideCommand.description.length > 0);

// no-IDE fallback: returns isError with useful explanation
const r = await ideCommand.execute({ args: [], raw: "/ide" }, FAKE_CTX);
check("content: is string",     typeof r.content === "string");
check("content: non-empty",     r.content.length > 0);
// No editor can be found (PATH forced empty), so execute() ALWAYS returns the fallback.
check("no-editor fallback: isError set", r.isError === true);
check("error: mentions no IDE found", r.content.includes("No supported IDE") || r.content.includes("Tried"));
check("error: contains cwd path",     r.content.includes("/home/test/project"));

// with file arg: path is joined to cwd
const r2 = await ideCommand.execute({ args: ["src/main.ts"], raw: "/ide src/main.ts" }, FAKE_CTX);
check("file arg: path contains src/main.ts", r2.content.includes("src/main.ts"));

console.error(`\nsmoke-ide-command: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
