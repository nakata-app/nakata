// Svelka Memory tool, the WRITE side of svelka's persistent memory. Facts the
// model saves go to ~/.svelka/memory/<name>.md, one fact per file, and are loaded
// back into the system prompt's "Memory" section on every later session by
// memdir's loadMemoryPrompt (the read side). This closes the loop: without this
// tool memories could only be placed by hand. The /memory slash command lists
// what is loaded; this tool lets the model add, update, and remove facts.

import type { Tool, ToolContext, ToolResultData } from "./types.ts";
import { writeMemory, listMemory, deleteMemory } from "../memdir/memdir.ts";

export const memoryTool: Tool = {
	name: "Memory",
	description:
		"Save a fact to persistent memory so future sessions remember it. Memory " +
		"survives across sessions and is injected into the system prompt at the " +
		"start of each one. actions: 'write' (create or overwrite a fact, needs " +
		"name + content; replacing a different existing fact requires expectedRevision from list), 'list' (see saved facts), 'delete' (remove one, needs " +
		"name + expectedRevision from list). Optional tier: 'semantic' (default — durable world-truth, e.g. 'the " +
		"project uses pnpm') or 'procedural' (high-priority how-to notes, e.g. 'to " +
		"rebuild run X — injected first'). Save selectively: durable decisions, " +
		"project facts, and things the user explicitly asked you to remember. Do " +
		"not save user response behavior preferences; the autonomous correction " +
		"learner handles those before tool calls. Do not save secrets or one-off " +
		"chatter. name is a short slug (letters/digits/.-_), one fact per name.",
	inputSchema: {
		type: "object",
		properties: {
			action: {
				type: "string",
				enum: ["write", "list", "delete"],
				description: "What to do: write, list, or delete a memory.",
			},
			name: {
				type: "string",
				description: "The memory's slug (required for write/delete).",
			},
			content: {
				type: "string",
				description: "The fact text to store (required for write).",
			},
			tier: {
				type: "string",
				enum: ["semantic", "procedural"],
				description:
					"Memory hierarchy tier (optional). 'semantic' = durable world truth (default). 'procedural' = how-to notes injected first.",
			},
			expectedRevision: {
				type: "string",
				description: "Current revision from list, required when replacing or deleting an existing fact. On conflict, list again and reconcile the peer change before retrying.",
			},
		},
		required: ["action"],
		additionalProperties: false,
	},
	readOnly: false,

	async execute(
		input: Record<string, unknown>,
		_ctx: ToolContext,
	): Promise<ToolResultData> {
		const action = typeof input.action === "string" ? input.action : "";
		const name = typeof input.name === "string" ? input.name : "";
		const content = typeof input.content === "string" ? input.content : "";

		if (action === "list") {
			const entries = listMemory();
			if (entries.length === 0) {
				return { content: "no saved memories yet" };
			}
			const lines = [`${entries.length} saved memory fact(s):`];
			for (const e of entries) {
				lines.push(`  ${e.name} (${e.tier}, revision=${e.revision}): ${e.preview}`);
			}
			return { content: lines.join("\n") };
		}

		if (action === "write") {
			if (!name.trim()) {
				return { content: "name is required for write", isError: true };
			}
			if (!content.trim()) {
				return { content: "content is required for write", isError: true };
			}
			const tier = input.tier === "procedural" ? "procedural" : "semantic";
			const res = writeMemory(name, content, undefined, tier,
				typeof input.expectedRevision === "string" ? input.expectedRevision : undefined);
			if (!res.ok) return { content: res.error, isError: true };
			return { content: `saved memory '${res.name}' (${res.path})` };
		}

		if (action === "delete") {
			if (!name.trim()) {
				return { content: "name is required for delete", isError: true };
			}
			const res = deleteMemory(name, undefined,
				typeof input.expectedRevision === "string" ? input.expectedRevision : undefined,
				input.tier === "semantic" || input.tier === "procedural" ? input.tier : undefined);
			if (!res.ok) return { content: res.error, isError: true };
			return {
				content: res.deleted
					? `deleted memory '${name.trim()}'`
					: `no memory named '${name.trim()}'`,
			};
		}

		return {
			content: `unknown action '${action}': use write, list, or delete`,
			isError: true,
		};
	},
};
