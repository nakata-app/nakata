// Svelka TaskUpdate tool, patch an existing task in the in-process store.
// Ported from svelka src/tools/task-update.ts; strips Zod/buildTool/
// session/disk/dependency-edge/metadata coupling; uses the svelka Tool
// contract directly. Supports status, owner, and a single appended comment.

import { getTask, updateTask } from "../tasks/store.ts";
import type { TaskStatus } from "../tasks/store.ts";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";

const VALID_STATUSES = new Set<string>([
	"pending",
	"in_progress",
	"completed",
	"cancelled",
]);

export const taskUpdateTool: Tool = {
	name: "TaskUpdate",
	description:
		"Update an existing task: change its status (pending|in_progress|completed|" +
		"cancelled), set an owner, or append a comment. Only fields provided are " +
		"changed. Returns the list of fields actually updated, or 'Task not found'.",
	inputSchema: {
		type: "object",
		properties: {
			taskId: {
				type: "string",
				description: "The ID of the task to update",
			},
			status: {
				type: "string",
				enum: ["pending", "in_progress", "completed", "cancelled"],
				description: "New status for the task",
			},
			owner: {
				type: "string",
				description: "New owner for the task",
			},
			comment: {
				type: "string",
				description: "A comment to append to the task's comment list",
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

		const scope = { cwd: _ctx.cwd, sessionId: _ctx.taskSessionId };
		const existing = getTask(taskId, scope);
		if (!existing) return { content: "Task not found", isError: true };

		const updatedFields: string[] = [];
		const patch: Parameters<typeof updateTask>[1] = {};

		// status
		if (input.status !== undefined) {
			const s = String(input.status);
			if (!VALID_STATUSES.has(s)) {
				return {
					content: `Invalid status '${s}'. Must be one of: pending, in_progress, completed, cancelled`,
					isError: true,
				};
			}
			if (s !== existing.status) {
				patch.status = s as TaskStatus;
				updatedFields.push("status");
			}
		}

		// owner
		if (input.owner !== undefined) {
			const owner = String(input.owner);
			if (owner !== existing.owner) {
				patch.owner = owner;
				updatedFields.push("owner");
			}
		}

		// comment (append)
		if (typeof input.comment === "string" && input.comment.trim()) {
			patch.comments = [...(existing.comments ?? []), input.comment.trim()];
			updatedFields.push("comment");
		}

		if (updatedFields.length === 0) {
			return { content: `No changes to task ${taskId}` };
		}

		updateTask(taskId, patch, scope);

		return {
			content: `Updated task ${taskId}: ${updatedFields.join(", ")}`,
		};
	},
};
