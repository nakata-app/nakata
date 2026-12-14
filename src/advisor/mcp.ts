// Svelka Advisor — read-only tool surface (MCP-shaped).
//
// These are the operations the advisor (ChatGPT Sol Max in M2, or the manual
// provider today) uses to pull evidence on demand. They are built as Svelka
// Tools so they ride the existing ToolRegistry — no parallel MCP server needed.
// Every tool here is readOnly:true and delegates to AdvisorContext, which has no
// write path. The security boundary is therefore structural: this factory NEVER
// produces a shell/write/commit/complete tool.
//
// For M2, the same set is what a ChatGPT-side MCP client would call
// (advisor_get_checkpoint, advisor_get_diff, ...). The names below use that
// prefix so the wire contract is already stable.

import type { Tool, ToolResultData } from "../tools/types.ts";
import type { AdvisorContext } from "./context.ts";

/** Names exposed to an external advisor. Kept in one place for the M2 MCP map. */
export const ADVISOR_TOOL_NAMES = [
	"advisor_get_checkpoint",
	"advisor_get_diff",
	"advisor_get_tests",
	"advisor_read_file",
	"advisor_get_events",
] as const;

/** Assert-safe: only these read-only tools may ever be advisor-reachable. */
export const ADVISOR_ALLOWED_TOOLS: ReadonlySet<string> = new Set(ADVISOR_TOOL_NAMES);

function ok(content: string): ToolResultData {
	return { content };
}

/**
 * Build the read-only advisor tool set bound to a context. The caller registers
 * these into a registry that is handed to the advisor provider ONLY — never the
 * worker's mutating registry.
 */
export function buildAdvisorReadTools(ctx: AdvisorContext): Tool[] {
	const checkpointId = {
		type: "object",
		properties: { checkpointId: { type: "string" } },
		required: ["checkpointId"],
	} as const;

	const getCheckpoint: Tool = {
		name: "advisor_get_checkpoint",
		description:
			"Return the full checkpoint record (goal, reason, worker summary/plan, changed files, tests). Read-only.",
		inputSchema: checkpointId as unknown as Record<string, unknown>,
		readOnly: true,
		concurrencySafe: true,
		async execute(input: Record<string, unknown>): Promise<ToolResultData> {
			const cp = ctx.getCheckpoint(String(input.checkpointId ?? ""));
			if (!cp) return { content: "checkpoint not found", isError: true };
			return ok(JSON.stringify(cp, null, 2));
		},
	};

	const getDiff: Tool = {
		name: "advisor_get_diff",
		description:
			"Return the independent working-tree diff vs HEAD (optionally scoped to paths). Do not trust the worker's summary over this. Read-only.",
		inputSchema: {
			type: "object",
			properties: { paths: { type: "array", items: { type: "string" } } },
		},
		readOnly: true,
		concurrencySafe: true,
		async execute(input: Record<string, unknown>): Promise<ToolResultData> {
			const paths = Array.isArray(input.paths) ? (input.paths as string[]) : undefined;
			return ok(ctx.getDiff(paths));
		},
	};

	const getTests: Tool = {
		name: "advisor_get_tests",
		description: "Return the test results recorded on a checkpoint. Read-only.",
		inputSchema: checkpointId as unknown as Record<string, unknown>,
		readOnly: true,
		concurrencySafe: true,
		async execute(input: Record<string, unknown>): Promise<ToolResultData> {
			const t = ctx.getTestResults(String(input.checkpointId ?? ""));
			return ok(t ? JSON.stringify(t, null, 2) : "# no test results recorded");
		},
	};

	const readFile: Tool = {
		name: "advisor_read_file",
		description:
			"Read a repo file (confined to repo root, byte-capped) to inspect evidence first-hand. Read-only.",
		inputSchema: {
			type: "object",
			properties: { path: { type: "string" } },
			required: ["path"],
		},
		readOnly: true,
		concurrencySafe: true,
		async execute(input: Record<string, unknown>): Promise<ToolResultData> {
			return ok(ctx.readFile(String(input.path ?? "")));
		},
	};

	const getEvents: Tool = {
		name: "advisor_get_events",
		description: "Return recent agent events for additional context. Read-only.",
		inputSchema: {
			type: "object",
			properties: { limit: { type: "number" } },
		},
		readOnly: true,
		concurrencySafe: true,
		async execute(input: Record<string, unknown>): Promise<ToolResultData> {
			const limit = typeof input.limit === "number" ? input.limit : 50;
			const events = await ctx.getRecentAgentEvents(limit);
			return ok(JSON.stringify(events, null, 2));
		},
	};

	return [getCheckpoint, getDiff, getTests, readFile, getEvents];
}

/**
 * Guard used at wiring time and in tests: throw if any tool outside the
 * read-only allow-list, or any non-read-only tool, is about to be exposed to the
 * advisor. This makes the security boundary a hard invariant, not a convention.
 */
export function assertAdvisorToolsReadOnly(tools: Tool[]): void {
	for (const t of tools) {
		if (!ADVISOR_ALLOWED_TOOLS.has(t.name)) {
			throw new Error(`Advisor security boundary: tool "${t.name}" is not in the read-only allow-list`);
		}
		if (!t.readOnly) {
			throw new Error(`Advisor security boundary: tool "${t.name}" is not readOnly`);
		}
	}
}
