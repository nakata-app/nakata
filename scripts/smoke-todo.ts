#!/usr/bin/env bun
// Smoke test: TodoWrite, the in-memory todo list with strict validation. Covers
// the validation branches, the "all completed -> cleared" rule, and the soft
// multiple-in_progress acceptance. Deterministic (module-level store, no I/O).

import { clearTodosIfAllDone, getTodos, setTodos, todoWriteTool } from "../src/tools/todo-write.ts";
import type { ToolContext } from "../src/tools/types.ts";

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

const ctx: ToolContext = { cwd: "/tmp", env: {}, readFileState: new Map() };
async function write(input: Record<string, unknown>): Promise<boolean> {
	setTodos([]); // isolate each case
	const r = await todoWriteTool.execute(input, ctx);
	return Boolean(r.isError);
}

async function main(): Promise<void> {
	// ── validation rejects ─────────────────────────────────────────────────────
	check("rejects todos that is not an array", await write({ todos: "nope" }));
	check("rejects an unknown top-level key", await write({ todos: [], extra: 1 }));
	check("rejects an item missing content", await write({ todos: [{ status: "pending" }] }));
	check("rejects an empty content", await write({ todos: [{ content: "", status: "pending" }] }));
	check("rejects an invalid status", await write({ todos: [{ content: "a", status: "doing" }] }));
	check(
		"rejects an empty activeForm when provided",
		await write({ todos: [{ content: "a", status: "in_progress", activeForm: "" }] }),
	);

	// ── valid writes persist ───────────────────────────────────────────────────
	{
		const err = await write({ todos: [{ content: "task1", status: "pending" }] });
		check("a valid todo is accepted and persisted", !err && getTodos().length === 1 && getTodos()[0]?.content === "task1");
	}
	{
		const err = await write({ todos: [{ content: "doing it", status: "in_progress", activeForm: "Doing it" }] });
		check("activeForm is persisted on an in_progress item", !err && getTodos()[0]?.activeForm === "Doing it");
	}

	// ── soft rule: multiple in_progress accepted (note, not error) ─────────────
	{
		const err = await write({
			todos: [
				{ content: "a", status: "in_progress" },
				{ content: "b", status: "in_progress" },
			],
		});
		check("multiple in_progress is accepted (soft rule), not rejected", !err && getTodos().length === 2);
	}

	// ── all completed -> persisted list cleared ────────────────────────────────
	{
		const err = await write({
			todos: [
				{ content: "a", status: "completed" },
				{ content: "b", status: "completed" },
			],
		});
		// The finished list is NOT wiped on the last tick anymore, so the footer can
		// show the full 2/2 completion; clearTodosIfAllDone (next user turn) clears it.
		check(
			"all-completed keeps the list visible as N/N",
			!err && getTodos().length === 2 && getTodos().every((t) => t.status === "completed"),
		);
		clearTodosIfAllDone();
		check("clearTodosIfAllDone wipes a fully-completed list", getTodos().length === 0);
	}

	setTodos([]); // leave the shared store clean
	console.error(`\nsmoke-todo: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
