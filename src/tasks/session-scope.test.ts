import { expect, test } from "bun:test";
import { createTask, getTask, listTasks, updateTask, stopTask, copySessionTasks } from "./store.ts";
import { taskCreateTool } from "../tools/task-create.ts";
import { taskGetTool } from "../tools/task-get.ts";
import { taskListTool } from "../tools/task-list.ts";
import { taskUpdateTool } from "../tools/task-update.ts";
import { taskStopTool } from "../tools/task-stop.ts";
import { taskOutputTool } from "../tools/task-output.ts";
import type { ToolContext } from "../tools/types.ts";

test("clear/resume and different repositories isolate active tasks", () => {
	const id = crypto.randomUUID();
	const a = { cwd: "/repo-a", sessionId: id };
	const b = { cwd: "/repo-a", sessionId: `${id}-fresh` };
	const otherRepo = { cwd: "/repo-b", sessionId: id };
	const task = createTask({ subject: "finish A" }, a);
	expect(listTasks(otherRepo)).toEqual([]);
	expect(getTask(task.id, b)).toBeUndefined();
	expect(updateTask(task.id, { status: "completed" }, b)).toBeUndefined();
	expect(stopTask(task.id, b)).toBe(false);
	expect(getTask(task.id, a)?.status).toBe("pending");
});

test("compaction carries tasks without sharing mutations with the archived session", () => {
	const a = { cwd: "/repo", sessionId: crypto.randomUUID() };
	const compacted = { ...a, sessionId: crypto.randomUUID() };
	const task = createTask({ subject: "continue after compact", comments: ["first"] }, a);
	copySessionTasks(a, compacted);
	expect(getTask(task.id, compacted)?.subject).toBe(task.subject);
	updateTask(task.id, { status: "completed" }, compacted);
	expect(getTask(task.id, a)?.status).toBe("pending");
});

test("task tools use their calling session for reads and mutations", async () => {
	const a = { cwd: "/tool-repo", taskSessionId: crypto.randomUUID(), env: {} } as ToolContext;
	const b = { ...a, taskSessionId: crypto.randomUUID() };
	await taskCreateTool.execute({ subject: "only session A" }, a);
	const [task] = listTasks({ cwd: a.cwd, sessionId: a.taskSessionId });
	expect(task).toBeDefined();
	expect((await taskListTool.execute({}, b)).content).toBe("No tasks found");
	for (const tool of [taskGetTool, taskOutputTool, taskUpdateTool, taskStopTool]) {
		const result = await tool.execute({ taskId: task!.id, status: "completed" }, b);
		expect(result.isError).toBe(true);
	}
	expect((await taskGetTool.execute({ taskId: task!.id }, a)).content).toContain("only session A");
	expect(getTask(task!.id, { cwd: a.cwd, sessionId: a.taskSessionId })?.status).toBe("pending");
});
