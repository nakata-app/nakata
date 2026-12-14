// Svelka Nest tool, the Director's recursive tree-dispatch primitive.
// The main agent (Director) or a Nest worker calls this to fan a list of
// tasks out to Nest workers that run CONCURRENTLY and may themselves spawn
// further workers via Nest. Each Nest worker runs with a ~150-token
// micro-prompt and a restricted toolset, returning structured results that
// propagate upward as a tree. The dispatch is provided by ctx.dispatchNest
// (wired by the entrypoint).

import type { Tool, ToolContext, ToolResultData } from "./types.ts";
import {
	NEST_PROFILE_NAMES,
	isNestProfileName,
	type NestProfileName,
} from "../director/profiles.ts";

export const nestTool: Tool = {
	name: "Nest",
	description:
		"Dispatch one or more workers IN PARALLEL for recursive analysis. Each " +
		"worker runs with a minimal prompt and a restricted toolset; workers may " +
		"themselves call Nest to spawn child workers, forming a tree. Results " +
		"aggregate upward. Workers cannot write/edit files or call Agent/Zeus. " +
		"Recursive fan-out uses a shared bounded task budget plus per-dispatch concurrency and a high emergency depth ceiling. Use for hierarchical codebase analysis, recursive " +
		"audits, or any task that decomposes naturally into sub-problems. " +
		`Types: ${NEST_PROFILE_NAMES.join(", ")}.`,
	inputSchema: {
		type: "object",
		properties: {
			tasks: {
				type: "array",
				description:
					"The Nest workers to run in parallel. Each may spawn children via Nest.",
				items: {
					type: "object",
					properties: {
						type: {
							type: "string",
							enum: NEST_PROFILE_NAMES,
							description:
								"Worker profile: nest-scout (grep/glob/read+Nest), " +
								"nest-reader (read/glob+Nest), " +
								"nest-searcher (grep/glob+Nest), " +
								"nest-tester (bash+Nest), " +
								"nest-verifier (read/bash+Nest), " +
								"nest-reviewer (read/grep+Nest).",
						},
						task: {
							type: "string",
							description:
								"Self-contained instruction for this worker (it sees nothing else).",
						},
					},
					required: ["type", "task"],
					additionalProperties: false,
				},
			},
		},
		required: ["tasks"],
		additionalProperties: false,
	},
	readOnly: false,
	// Only reachable by a worker whose profile.tools explicitly lists "Nest"
	// (the nest-* profiles); plain Zeus profiles never list it, so this flag
	// alone does not let Zeus workers recurse.
	zeusEligible: true,

	async execute(
		input: Record<string, unknown>,
		ctx: ToolContext,
	): Promise<ToolResultData> {
		if (!ctx.dispatchNest) {
			return {
				content: "Nest dispatch is not available in this context",
				isError: true,
			};
		}
		const raw = Array.isArray(input.tasks) ? input.tasks : [];
		if (raw.length === 0) {
			return { content: "tasks is required and must be a non-empty array", isError: true };
		}
		const tasks: { type: NestProfileName; task: string }[] = [];
		for (const t of raw) {
			const o = (t ?? {}) as Record<string, unknown>;
			const type = typeof o.type === "string" ? o.type : "";
			const task = typeof o.task === "string" ? o.task : "";
			if (!isNestProfileName(type)) {
				return {
					content: `invalid Nest type "${type}"; must be one of: ${NEST_PROFILE_NAMES.join(", ")}`,
					isError: true,
				};
			}
			if (!task.trim()) {
				return { content: "each Nest task must have a non-empty 'task'", isError: true };
			}
			tasks.push({ type, task });
		}
		return ctx.dispatchNest(tasks);
	},
};
