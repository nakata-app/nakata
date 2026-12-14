// Svelka TaskGet tool, retrieve a single task from the in-process store.
// Ported from svelka src/tools/task-get.ts; strips Zod/buildTool/
// session/disk coupling; uses the svelka Tool contract directly.

import { getTask } from "../tasks/store.ts";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";

export const taskGetTool: Tool = {
	name: "TaskGet",
	description:
		"Retrieve a single task by its ID. Returns the task's subject, status, " +
		"description, owner, blockedBy list, and any comments. Returns " +
		"'Task not found' when no task has that id.",
	inputSchema: {
		type: "object",
		properties: {
			taskId: {
				type: "string",
				description: "The ID of the task to retrieve",
			},
		},
		required: ["taskId"],
		additionalProperties: false,
	},
	readOnly: true,
	concurrencySafe: true,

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

		const task = getTask(taskId, { cwd: _ctx.cwd, sessionId: _ctx.taskSessionId });
		if (!task) return { content: "Task not found", isError: true };

		const lines: string[] = [
			`Task ${task.id}: ${task.subject}`,
			`Status: ${task.status}`,
		];
		if (task.description) lines.push(`Description: ${task.description}`);
		if (task.owner) lines.push(`Owner: ${task.owner}`);
		if (task.blockedBy && task.blockedBy.length > 0) {
			lines.push(`Blocked by: ${task.blockedBy.join(", ")}`);
		}
		if (task.comments && task.comments.length > 0) {
			lines.push("Comments:");
			for (const c of task.comments) lines.push(`  - ${c}`);
		}

		return { content: lines.join("\n") };
	},
};
