// Svelka TaskStop tool, mark a task as cancelled in the in-process store.
// Ported from svelka src/tools/task-stop.ts; strips Zod/buildTool/
// session/disk/background-process coupling. Here TaskStop sets the task
// status to 'cancelled' (non-destructive; history preserved).
// Uses the svelka Tool contract directly.

import { stopTask } from "../tasks/store.ts";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";

export const taskStopTool: Tool = {
	name: "TaskStop",
	description:
		"Stop (cancel) a task by its ID. Marks the task status as 'cancelled' so " +
		"it no longer blocks dependent tasks. The task record is preserved and " +
		"visible in TaskList. Returns 'Task not found' if the id is unknown.",
	inputSchema: {
		type: "object",
		properties: {
			taskId: {
				type: "string",
				description: "The ID of the task to cancel",
			},
		},
		required: ["taskId"],
		additionalProperties: false,
	},
	readOnly: false,

	async execute(
		input: Record<string, unknown>,
		_ctx: ToolContext,
	): Promise<ToolResultData> {
		const taskId =
			typeof input.taskId === "string" ? input.taskId.trim() : "";
		if (!taskId) {
			return {
				content: "taskId is required and must be a non-empty string",
				isError: true,
			};
		}

		const found = stopTask(taskId, { cwd: _ctx.cwd, sessionId: _ctx.taskSessionId });
		if (!found) return { content: "Task not found", isError: true };

		return { content: `Task ${taskId} stopped (cancelled)` };
	},
};
