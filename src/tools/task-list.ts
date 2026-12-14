// Svelka TaskList tool, list all tasks in the in-process store. Read-only.
// Ported from svelka src/tools/task-list.ts; strips Zod/buildTool/
// session/disk/metadata coupling; uses the svelka Tool contract directly.

import { listTasks } from "../tasks/store.ts";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";

export const taskListTool: Tool = {
	name: "TaskList",
	description:
		"List all tasks with their id, status, subject, owner, and any unresolved " +
		"blockedBy dependencies. Returns 'No tasks found' when the list is empty. " +
		"Use TaskGet for a single task's full detail including comments.",
	inputSchema: {
		type: "object",
		properties: {},
		additionalProperties: false,
	},
	readOnly: true,
	concurrencySafe: true,

	async execute(
		_input: Record<string, unknown>,
		_ctx: ToolContext,
	): Promise<ToolResultData> {
		const tasks = listTasks({ cwd: _ctx.cwd, sessionId: _ctx.taskSessionId });
		if (tasks.length === 0) return { content: "No tasks found" };

		// Completed/cancelled tasks no longer actively block, filter them from
		// the blockedBy display (mirrors svelka task-list.ts resolved set logic).
		const resolved = new Set(
			tasks
				.filter((t) => t.status === "completed" || t.status === "cancelled")
				.map((t) => t.id),
		);

		const lines = tasks.map((task) => {
			const owner = task.owner ? ` (${task.owner})` : "";
			const stillBlockedBy = (task.blockedBy ?? []).filter(
				(id) => !resolved.has(id),
			);
			const blocked =
				stillBlockedBy.length > 0
					? ` [blocked by ${stillBlockedBy.join(", ")}]`
					: "";
			return `${task.id} [${task.status}] ${task.subject}${owner}${blocked}`;
		});

		return { content: lines.join("\n") };
	},
};
