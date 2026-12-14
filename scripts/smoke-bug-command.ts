#!/usr/bin/env bun
// Smoke tests for src/commands/builtin/bug.ts
// Hermetic: no network call made, just URL generation + content checks.

import { bugCommand } from "../src/commands/builtin/bug.ts";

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
	cwd: "/home/test",
	sessionId: "12345678-1234-4234-8234-cafe00000003",
	sessionPath: "/tmp/sess.jsonl",
	model: "claude-sonnet-4-6",
	settings: {},
	toolNames: [] as string[],
	commands: [] as { name: string; description: string; type: "prompt" | "local" | "jsx" }[],
};

// metadata
check("name: bug",              bugCommand.name === "bug");
check("type: local",            bugCommand.type === "local");
check("description non-empty",  bugCommand.description.length > 0);

// no args: returns URL + diagnostics
const r = await bugCommand.execute({ args: [], raw: "/bug" }, FAKE_CTX);
check("content: is string",     typeof r.content === "string");
check("content: has URL",       r.content.includes("http"));
check("content: no isError",    !r.isError);
check("content: has model",     r.content.includes("claude-sonnet-4-6"));
check("content: has cwd",       r.content.includes("/home/test"));

// with title: URL includes encoded title
const r2 = await bugCommand.execute({ args: ["crash", "on", "startup"], raw: "/bug crash on startup" }, FAKE_CTX);
check("with title: URL has encoded title", r2.content.includes(encodeURIComponent("crash on startup")));
check("with title: still has diagnostics", r2.content.includes("model"));

// single word title
const r3 = await bugCommand.execute({ args: ["freeze"], raw: "/bug freeze" }, FAKE_CTX);
check("single word title: URL contains it", r3.content.includes("freeze"));

console.error(`\nsmoke-bug-command: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
