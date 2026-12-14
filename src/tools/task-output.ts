// Svelka TaskOutput tool, return the comments/output log of a task.
// In the harness, TaskOutput surfaces a running task's stdout/stderr. In svelka,
// tasks are in-memory state objects; their "output" is the comments list plus
// the status, subject, and description, everything added via TaskUpdate.
// Useful when an orchestrating agent needs to inspect what a sub-task logged
// without re-reading the full TaskGet format.

import { getTask } from "../tasks/store.ts";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";

export const taskOutputTool: Tool = {
	name: "TaskOutput",
	description:
		"Return the output log (comments, status, description) of a task by its " +
		"ID. Useful for inspecting what sub-tasks logged via TaskUpdate. Returns " +
		"all comments in order plus current status. Errors if the task ID is unknown.",
	inputSchema: {
		type: "object",
		properties: {
			taskId: {
				type: "string",
				description: "The ID of the task to read output from.",
			},
		},
		required: ["taskId"],
		additionalProperties: false,
	},
	readOnly: true,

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
		if (!task) {
			return { content: `Task not found: ${taskId}`, isError: true };
		}

		const lines: string[] = [
			`Task ${task.id} [${task.status}]: ${task.subject}`,
		];
		if (task.description) {
			lines.push(`Description: ${task.description}`);
		}
		if (task.owner) {
			lines.push(`Owner: ${task.owner}`);
		}
		if (task.blockedBy && task.blockedBy.length > 0) {
			lines.push(`Blocked by: ${task.blockedBy.join(", ")}`);
		}
		const comments = task.comments ?? [];
		if (comments.length === 0) {
			lines.push("Output: (no comments yet)");
		} else {
			lines.push(`Output (${comments.length} comment${comments.length === 1 ? "" : "s"}):`);
			for (let i = 0; i < comments.length; i++) {
				lines.push(`  [${i + 1}] ${comments[i]}`);
			}
		}

		return { content: lines.join("\n") };
	},
};
