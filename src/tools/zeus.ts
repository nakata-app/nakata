// Svelka Zeus tool, the Director's parallel dispatch primitive (Director-Zeus).
// The main agent (Director) calls this to fan a list of mechanical tasks out to
// read-only "Zeus" workers that run CONCURRENTLY, each with a minimal prompt and
// a restricted toolset, returning one aggregated report. Token-efficient: a Zeus
// carries a ~150-token prompt instead of the full system prompt. The actual
// dispatch is provided by ctx.dispatchZeus (wired by the entrypoint). Zeus
// workers cannot write, edit, or spawn further agents.

import type { Tool, ToolContext, ToolResultData } from "./types.ts";
import {
	ZEUS_READONLY_PROFILE_NAMES,
	isZeusProfileName,
	type ZeusProfileName,
} from "../director/profiles.ts";

export const zeusTool: Tool = {
	name: "Zeus",
	description:
		"Dispatch one or more read-only worker agents (Zeus) IN PARALLEL for " +
		"mechanical work, code search, file reading, running tests/lint, external " +
		"research, verification, review. Each Zeus returns CLAIM+EVIDENCE pairs " +
		"(path:line, cmd output, or not_found); claims without evidence are marked " +
		"UNVERIFIED and confidence is capped, so do not treat them as fact. Workers " +
		"run concurrently: batch independent investigations in ONE call. " +
		"BACKGROUND: pass background=true to dispatch early and keep working; " +
		"the result is a session handle (use ZeusJoin later, ZeusStatus to " +
		"inspect). Use background when you have independent work to do while " +
		"workers run; omit it (blocking) only when the next step needs the " +
		"results immediately. " +
		"Zeus workers cannot modify files or call other agents, do Write/Edit yourself. " +
		`Types: ${ZEUS_READONLY_PROFILE_NAMES.join(", ")}.`,
	inputSchema: {
		type: "object",
		properties: {
			background: {
				type: "boolean",
				description:
					"Dispatch workers in the background and return a session handle immediately. Multi-worker fan-out defaults to true so the parent remains responsive; set false only when the very next step requires all results.",
			},
			tasks: {
				type: "array",
				description:
					"The Zeus workers to run in parallel. Batch independent tasks together.",
				items: {
					type: "object",
					properties: {
						type: {
							type: "string",
							enum: ZEUS_READONLY_PROFILE_NAMES,
							description:
								"Worker profile: scout(grep/glob/read), reader(read/glob), " +
								"searcher(grep/glob), tester(bash), linter(bash), " +
								"webscout(websearch/webfetch), verifier(read/bash), reviewer(read/grep).",
						},
						task: {
							type: "string",
							description:
								"Self-contained instruction for this worker (it sees nothing else).",
						},
						context: {
							type: "string",
							description:
								"Optional wider user/prior context (goal, file, constraint) to prepend so the worker knows the ask without restating it.",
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
	concurrencySafe: false,

	async execute(
		input: Record<string, unknown>,
		ctx: ToolContext,
	): Promise<ToolResultData> {
		const raw = Array.isArray(input.tasks) ? input.tasks : [];
		if (raw.length === 0) {
			return { content: "tasks is required and must be a non-empty array", isError: true };
		}
		const tasks: { type: ZeusProfileName; task: string; context?: string }[] = [];
		for (const t of raw) {
			const o = (t ?? {}) as Record<string, unknown>;
			const type = typeof o.type === "string" ? o.type : "";
			const task = typeof o.task === "string" ? o.task : "";
			const context = typeof o.context === "string" ? o.context : undefined;
			if (!isZeusProfileName(type) || !ZEUS_READONLY_PROFILE_NAMES.includes(type as Exclude<ZeusProfileName, "editor">)) {
				return {
					content: `invalid Zeus type "${type}"; concurrent Zeus is read-only and must be one of: ${ZEUS_READONLY_PROFILE_NAMES.join(", ")}`,
					isError: true,
				};
			}
			if (!task.trim()) {
				return { content: "each Zeus task must have a non-empty 'task'", isError: true };
			}
			tasks.push(context ? { type, task, context } : { type, task });
		}
		// Parallel fan-out is long-running by nature. Default multi-worker calls to
		// background so the parent sampling loop can keep working and drain queued
		// user steering while workers run. A caller may explicitly request
		// background=false when its immediate next step truly depends on the report.
		const background = input.background === true || (input.background === undefined && tasks.length > 1);
		if (background) {
			if (!ctx.dispatchZeusBackground) {
				return {
					content: "Zeus background dispatch is not available in this context; call Zeus without background instead",
					isError: true,
				};
			}
			const { sessionId, total } = ctx.dispatchZeusBackground(tasks, { signal: ctx.signal });
			return {
				content: `Zeus background session ${sessionId} started (${total} workers). Continue independent work; join with ZeusJoin when results are needed, inspect with ZeusStatus.`,
			};
		}
		if (!ctx.dispatchZeus) {
			return {
				content: "Zeus dispatch is not available in this context",
				isError: true,
			};
		}
		return ctx.dispatchZeus(tasks);
	},
};
