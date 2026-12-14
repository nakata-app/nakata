// Smoke tests for src/commands/builtin/btw.ts.
// Covers: metadata, registry properties, execute() stubs (no args / with args).
// Hermetic: no network, no provider, no filesystem.

import { btwCommand } from "../src/commands/builtin/btw.ts";
import type { CommandContext, CommandInput } from "../src/commands/types.ts";
import {
	buildBtwContext,
	buildBtwPrompt,
} from "../src/tui2/shared/btw.ts";

let passed = 0;
let failed = 0;

function check(label: string, got: unknown, expected: unknown): void {
	if (JSON.stringify(got) === JSON.stringify(expected)) {
		console.log(`  ok  ${label}`);
		passed++;
	} else {
		console.error(`  FAIL ${label}`);
		console.error(`       got:      ${JSON.stringify(got)}`);
		console.error(`       expected: ${JSON.stringify(expected)}`);
		failed++;
	}
}

function ok(label: string, cond: boolean): void {
	check(label, cond, true);
}

const ctx = {
	cwd: "/tmp",
	sessionId: "test",
	sessionPath: "/tmp/test",
	model: "test",
	settings: {},
	toolNames: [],
	commands: [],
} as CommandContext;

// ── 1. Metadata ───────────────────────────────────────────────────────────────
check("type: local", btwCommand.type, "local");
check("name: btw", btwCommand.name, "btw");
ok("description: non-empty", typeof btwCommand.description === "string" && btwCommand.description.length > 0);
ok("interactiveOnly: true", btwCommand.interactiveOnly === true);

// ── 2. execute() with no args → usage message ────────────────────────────────
const emptyInput: CommandInput = { args: [], raw: "/btw" };
const emptyResult = await btwCommand.execute(emptyInput, ctx);
ok("no args: returns object", typeof emptyResult === "object" && emptyResult !== null);
ok("no args: content is string", typeof emptyResult?.content === "string");
ok("no args: content mentions 'Usage'", emptyResult?.content?.includes("Usage") ?? false);

// ── 3. execute() with whitespace-only args → usage ───────────────────────────
const wsInput: CommandInput = { args: ["  ", "\t"], raw: "/btw   " };
const wsResult = await btwCommand.execute(wsInput, ctx);
ok("whitespace args: content mentions 'Usage'", wsResult?.content?.includes("Usage") ?? false);

// ── 4. execute() with a real question → interactive-only message ─────────────
const realInput: CommandInput = { args: ["what", "is", "2+2?"], raw: "/btw what is 2+2?" };
const realResult = await btwCommand.execute(realInput, ctx);
ok("real question: returns object", typeof realResult === "object" && realResult !== null);
ok("real question: content is string", typeof realResult?.content === "string");
ok("real question: content mentions interactive", realResult?.content?.toLowerCase().includes("interactive") ?? false);

// ── 5. execute() with single word arg → interactive-only message ─────────────
const singleInput: CommandInput = { args: ["why"], raw: "/btw why" };
const singleResult = await btwCommand.execute(singleInput, ctx);
ok("single arg: not usage (has content)", singleResult?.content !== undefined);
ok("single arg: does not say Usage", !(singleResult?.content?.includes("Usage") ?? false));

// ── 6. Side-call prompt isolates the current question ────────────────────────
const prompt = buildBtwPrompt("başka iş var mıydı");
ok(
	"prompt: matches the reference side-question reminder",
	prompt.startsWith(
		"<system-reminder>This is a side question from the user. You must answer this question directly in a single response.",
	),
);
ok(
	"prompt: preserves the reference no-tools constraint",
	prompt.includes("You have NO tools available"),
);
ok(
	"prompt: places the question after the reminder",
	prompt.endsWith("</system-reminder>\n\nbaşka iş var mıydı"),
);
const forkContext = buildBtwContext(
	[
		{ kind: "user", text: "old question" },
		{ kind: "assistant", text: "old answer" },
		{ kind: "user", text: "current question" },
		{ kind: "assistant", text: "partial main answer" },
	],
	true,
);
check("context: strips the in-progress assistant response", forkContext.length, 3);
check("context: keeps the current user question", forkContext.at(-1)?.content, "current question");

// ── summary ───────────────────────────────────────────────────────────────────
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
