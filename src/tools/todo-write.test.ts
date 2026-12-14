import { afterEach, describe, expect, test } from "bun:test";
import { clearTodosIfAllDone, getTodos, setTodos, todoWriteTool } from "./todo-write.ts";
import type { ToolContext } from "./types.ts";

const ctx = {} as ToolContext;

afterEach(() => setTodos([]));

async function write(todos: Array<{ content: string; status: string }>) {
	return todoWriteTool.execute({ todos }, ctx);
}

describe("TodoWrite completion counting (footer N/N bug)", () => {
	test("a fully-completed list STAYS as N/N — it is not wiped on the last tick", async () => {
		// Regression: previously, when every task became completed the list was
		// cleared immediately, so the footer jumped from a partial count (e.g. 1/4)
		// straight to nothing and never showed the satisfying 4/4.
		await write([
			{ content: "a", status: "completed" },
			{ content: "b", status: "completed" },
			{ content: "c", status: "completed" },
			{ content: "d", status: "completed" },
		]);
		const todos = getTodos();
		expect(todos).toHaveLength(4);
		expect(todos.every((t) => t.status === "completed")).toBe(true);
		// Footer math: done === total → "4/4".
		expect(todos.filter((t) => t.status === "completed").length).toBe(4);
	});

	test("a partial list reports the right done/total", async () => {
		await write([
			{ content: "a", status: "completed" },
			{ content: "b", status: "in_progress" },
			{ content: "c", status: "pending" },
			{ content: "d", status: "pending" },
		]);
		const todos = getTodos();
		expect(todos).toHaveLength(4);
		expect(todos.filter((t) => t.status === "completed").length).toBe(1); // 1/4
	});

	test("clearTodosIfAllDone wipes a finished list but keeps an unfinished one", async () => {
		await write([
			{ content: "a", status: "completed" },
			{ content: "b", status: "completed" },
		]);
		clearTodosIfAllDone();
		expect(getTodos()).toHaveLength(0); // all done → cleared on the next turn

		await write([
			{ content: "a", status: "completed" },
			{ content: "b", status: "pending" },
		]);
		clearTodosIfAllDone();
		expect(getTodos()).toHaveLength(2); // still work left → kept
	});
});
