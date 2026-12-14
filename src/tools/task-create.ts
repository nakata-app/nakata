// Svelka TaskCreate tool, creates a new in-process task in the shared store.
// Ported from svelka src/tools/task-create.ts; strips Zod/buildTool/
// disk-persistence coupling; uses the svelka Tool contract directly.

import { createTask } from "../tasks/store.ts";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";

export const taskCreateTool: Tool = {
	name: "TaskCreate",
	description:
		"Create a new task in the structured task list. The task is held in memory " +
		"for the lifetime of the process and created with status 'pending'. Provide " +
		"a subject (brief imperative title), an optional description, and optional " +
		"blockedBy (array of task IDs this task depends on). Use TaskList/TaskGet " +
		"to read tasks and TaskUpdate to change status or add comments.",
	inputSchema: {
		type: "object",
		properties: {
			subject: {
				type: "string",
				minLength: 1,
				description: "A brief, imperative title for the task",
			},
			description: {
				type: "string",
				description: "What needs to be done (optional)",
			},
			blockedBy: {
				type: "array",
				items: { type: "string" },
				description: "Task IDs that must complete before this task can start",
			},
		},
		required: ["subject"],
		additionalProperties: false,
	},
	readOnly: false,

	async execute(
		input: Record<string, unknown>,
		_ctx: ToolContext,
	): Promise<ToolResultData> {
		const subject =
			typeof input.subject === "string" ? input.subject.trim() : "";
		if (!subject) {
			return {
				content: "subject is required and must be a non-empty string",
				isError: true,
			};
		}

		const description =
			typeof input.description === "string" ? input.description : undefined;

		const blockedBy: string[] | undefined = Array.isArray(input.blockedBy)
			? (input.blockedBy as unknown[]).filter(
					(x): x is string => typeof x === "string",
				)
			: undefined;

		const task = createTask({
			subject,
			...(description !== undefined && { description }),
			...(blockedBy !== undefined && { blockedBy }),
		}, { cwd: _ctx.cwd, sessionId: _ctx.taskSessionId });

		return {
			content: `Task created: ${task.id} (${task.subject}) [${task.status}]`,
		};
	},
};
