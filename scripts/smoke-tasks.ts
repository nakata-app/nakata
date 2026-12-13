#!/usr/bin/env bun
// Smoke test: the in-process Task store via its tools (TaskCreate/Get/Update/
// Stop/List), a shared state machine (status transitions, blockedBy, comments),
// never unit-tested. Deterministic (module-singleton store, no I/O). Cases are
// order-independent: each threads the id returned by TaskCreate.

import { taskCreateTool } from "../src/tools/task-create.ts";
import { taskGetTool } from "../src/tools/task-get.ts";
import { taskListTool } from "../src/tools/task-list.ts";
import { taskOutputTool } from "../src/tools/task-output.ts";
import { taskStopTool } from "../src/tools/task-stop.ts";
import { taskUpdateTool } from "../src/tools/task-update.ts";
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
async function call(tool: { execute: (i: Record<string, unknown>, c: ToolContext) => Promise<{ content: string; isError?: boolean }> }, input: Record<string, unknown>): Promise<{ c: string; err: boolean }> {
	const r = await tool.execute(input, ctx);
	return { c: typeof r.content === "string" ? r.content : "", err: Boolean(r.isError) };
}
async function createTask(subject: string, extra: Record<string, unknown> = {}): Promise<string> {
	const { c } = await call(taskCreateTool, { subject, ...extra });
	return c.match(/Task created: (\S+) /)?.[1] ?? "";
}

async function main(): Promise<void> {
	// ── create ─────────────────────────────────────────────────────────────────
	check("TaskCreate without a subject errors", (await call(taskCreateTool, {})).err);
	const id = await createTask("write the docs");
	check("TaskCreate returns an id", id.length > 0);

	// ── get ────────────────────────────────────────────────────────────────────
	{
		const { c, err } = await call(taskGetTool, { taskId: id });
		check("TaskGet returns the subject + pending status", !err && c.includes("write the docs") && c.toLowerCase().includes("pending"));
	}
	check("TaskGet on an unknown id errors", (await call(taskGetTool, { taskId: "no-such-id" })).err);

	// ── update: status, comment ─────────────────────────────────────────────────
	{
		const { err } = await call(taskUpdateTool, { taskId: id, status: "in_progress" });
		const got = await call(taskGetTool, { taskId: id });
		check("TaskUpdate changes status to in_progress", !err && got.c.toLowerCase().includes("in_progress"));
	}
	check("TaskUpdate with an invalid status errors", (await call(taskUpdateTool, { taskId: id, status: "frobnicate" })).err);
	check("TaskUpdate on an unknown id errors", (await call(taskUpdateTool, { taskId: "no-such-id", status: "completed" })).err);
	{
		await call(taskUpdateTool, { taskId: id, comment: "MARKER_COMMENT_42" });
		const got = await call(taskGetTool, { taskId: id });
		check("TaskUpdate appends a comment visible via TaskGet", got.c.includes("MARKER_COMMENT_42"));
	}

	// ── blockedBy surfaces in TaskGet ───────────────────────────────────────────
	{
		const blocked = await createTask("dependent task", { blockedBy: [id] });
		const got = await call(taskGetTool, { taskId: blocked });
		check("TaskCreate blockedBy surfaces in TaskGet", got.c.toLowerCase().includes("blocked by") && got.c.includes(id));
	}

	// ── list includes the task ──────────────────────────────────────────────────
	{
		const { c, err } = await call(taskListTool, {});
		check("TaskList includes a created task id", !err && c.includes(id));
	}

	// ── TaskOutput ───────────────────────────────────────────────────────────────
	{
		const outId = await createTask("output-test task", { description: "test desc" });
		await call(taskUpdateTool, { taskId: outId, comment: "step 1 done" });
		await call(taskUpdateTool, { taskId: outId, comment: "step 2 done" });
		const { c, err } = await call(taskOutputTool, { taskId: outId });
		check("TaskOutput returns subject in output", !err && c.includes("output-test task"));
		check("TaskOutput includes description", c.includes("test desc"));
		check("TaskOutput lists both comments", c.includes("step 1 done") && c.includes("step 2 done"));
		check("TaskOutput shows comment count", c.includes("2 comment"));
	}
	{
		const { c, err } = await call(taskOutputTool, { taskId: "no-such-id" });
		check("TaskOutput on unknown id errors", err && c.includes("Task not found"));
	}
	{
		const { err } = await call(taskOutputTool, { taskId: "" });
		check("TaskOutput with empty taskId errors", err);
	}
	{
		// Task with no comments yet
		const noCommentId = await createTask("fresh task");
		const { c, err } = await call(taskOutputTool, { taskId: noCommentId });
		check("TaskOutput on task with no comments: no error", !err);
		check("TaskOutput on task with no comments: says no comments", c.includes("no comments yet"));
	}

	// ── stop -> cancelled ───────────────────────────────────────────────────────
	{
		const { err } = await call(taskStopTool, { taskId: id });
		const got = await call(taskGetTool, { taskId: id });
		check("TaskStop cancels the task", !err && got.c.toLowerCase().includes("cancelled"));
	}
	check("TaskStop on an unknown id errors", (await call(taskStopTool, { taskId: "no-such-id" })).err);

	console.error(`\nsmoke-tasks: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
