import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The TUI entry layer spans entry.ts and its extracted slash-command dispatcher.
const entrySource = ["./entry.ts", "./slash-dispatch.ts"]
	.map((path) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8"))
	.join("\n");
// The query layer spans query.ts and its extracted terminal-event handlers.
const querySource = ["../agent/query.ts", "../agent/query-finalize.ts"]
	.map((path) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8"))
	.join("\n");
// The engine loop spans engine.ts and the turn halves extracted from it.
const engineSource = ["../agent/engine.ts", "../agent/turn-finalize.ts", "../agent/turn-loop.ts", "../agent/turn-guard.ts"]
	.map((path) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8"))
	.join("\n");
const runTurnSource = readFileSync(fileURLToPath(new URL("./shared/run-turn.ts", import.meta.url)), "utf8");

test("generic background tool deferral is absent from the production turn path", () => {
	expect(entrySource).not.toContain("BackgroundToolQueue");
	expect(entrySource).not.toContain("deferToolExecution");
	expect(runTurnSource).not.toContain("deferToolExecution");
	expect(querySource).not.toContain("deferToolExecution");
	expect(engineSource).not.toContain("Background tool work is still pending");
	expect(engineSource).not.toContain("background_tool_pending");
});

test("background process exit listener cannot re-engage the model", () => {
	expect(entrySource).toContain("setBackgroundExitListener(null);");
	expect(entrySource).not.toContain("SVELKA_BG_NOTIFY");
	expect(entrySource).not.toContain("Automated notification, not a user message.");
});

test("ordinary input cannot silently create a goal", () => {
	const matches = [...entrySource.matchAll(/loopCtl\.setActiveGoal\(/g)];
	expect(matches).toHaveLength(1);
	const index = matches[0]!.index;
	expect(entrySource.slice(Math.max(0, index - 1800), index)).toContain('if (name === "goal")');
});

test("persisted task or lifecycle goal state is not injected into fresh turns", () => {
	expect(querySource).not.toContain("buildResumeContext(");
	expect(querySource).not.toContain("Active goal (resumed from persisted lifecycle state)");
	expect(runTurnSource).not.toContain("formatActiveTasksBlock");
	expect(runTurnSource).not.toContain("[active tasks]");
});
