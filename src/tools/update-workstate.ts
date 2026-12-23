// update-workstate.ts, Svelka UpdateWorkState tool.
//
// The agent's self-maintained "where are we" document (Objective / Important
// Details / Work State / Next Move / Relevant Files), persisted project-scoped
// so it survives session restarts. Keeps an agent-maintained state summary the
// user can ask for at any time.
//
// Semantics:
//   • PARTIAL UPDATE (merge): only the fields the model sends are updated;
//     omitted fields keep their previous value. Send an empty array to clear
//     a list field, or an empty string to clear objective/nextMove.
//   • Always returns the rendered state so the model sees the merge result.
//   • readOnly: false (writes project state). Persistence is cross-process
//     serialized and revision-checked; stale writers fail instead of clobbering.

import type { Tool, ToolContext, ToolResultData } from "./types.ts";
import {
	loadTaskState,
	renderWorkState,
	saveWorkState,
	type WorkState,
} from "../agent/workstate.ts";

function asStringList(value: unknown): string[] | null {
	if (value === undefined) return null;
	if (!Array.isArray(value)) return null;
	return value.filter((v): v is string => typeof v === "string");
}

async function executeUpdateWorkState(
	input: Record<string, unknown>,
	ctx: ToolContext,
): Promise<ToolResultData> {
	const current = loadTaskState(ctx.cwd, ctx.taskSessionId);
	const rawWorkState = input["workState"];
	if (rawWorkState !== undefined && (rawWorkState === null || typeof rawWorkState !== "object" || Array.isArray(rawWorkState))) {
		return {
			content: `Input validation error: "workState" must be an object with optional "completed" / "active" / "blocked" string arrays (got ${JSON.stringify(rawWorkState)}).`,
			isError: true,
		};
	}
	const group = rawWorkState as Record<string, unknown> | undefined;

	const merged: WorkState = {
		objective:
			typeof input["objective"] === "string"
				? input["objective"]
				: current.objective,
		importantDetails:
			asStringList(input["importantDetails"]) ?? current.importantDetails,
		workState: {
			completed:
				asStringList(group?.completed) ?? current.workState.completed,
			active:
				asStringList(group?.active) ?? current.workState.active,
			blocked:
				asStringList(group?.blocked) ?? current.workState.blocked,
		},
		nextMove:
			typeof input["nextMove"] === "string" ? input["nextMove"] : current.nextMove,
		relevantFiles:
			asStringList(input["relevantFiles"]) ?? current.relevantFiles,
		updatedAt: current.updatedAt,
		revision: current.revision,
		...(current.sessionId ? { sessionId: current.sessionId } : {}),
		...(current.lastReliableAction ? { lastReliableAction: current.lastReliableAction } : {}),
		...(current.createdAt ? { createdAt: current.createdAt } : {}),
	};

	const saved = saveWorkState(ctx.cwd, merged, ctx.taskSessionId);
	return { content: `Work state updated.\n\n${renderWorkState(saved)}` };
}

export const updateWorkStateTool: Tool = {
	name: "UpdateWorkState",
	description:
		"Maintain an agent-side summary of where the work stands: Objective, " +
		"ImportantDetails, WorkState (completed/active/blocked), NextMove, and " +
		"RelevantFiles. Persisted per project, so it survives session restarts; " +
		"call it on significant state changes (goal set, milestone reached, " +
		"blocker hit, plan changed) and when the user asks you to remember where " +
		"things stand. It is a PARTIAL update: only the fields you send change; " +
		"send an empty array to clear a list, empty string to clear a text field. " +
		"Keep entries concise, this is a roadmap, not a transcript.",
	inputSchema: {
		type: "object",
		properties: {
			objective: {
				type: "string",
				description:
					"The current goal, one sentence, an outcome not an instruction.",
			},
			importantDetails: {
				type: "array",
				items: { type: "string" },
				description:
					"Current user decisions, prohibitions and verified findings. Replace obsolete decisions after corrections. Keep to a handful of lines.",
			},
			workState: {
				type: "object",
				description:
					"Where the work currently stands. Each list is mutually exclusive: one item lives in exactly one list at a time.",
				properties: {
					completed: {
						type: "array",
						items: { type: "string" },
						description: "Finished milestones.",
					},
					active: {
						type: "array",
						items: { type: "string" },
						description: "Currently in progress (keep to one or two).",
					},
					blocked: {
						type: "array",
						items: { type: "string" },
						description: "Blocked items and the blocker.",
					},
				},
				additionalProperties: false,
			},
			nextMove: {
				type: "string",
				description:
					"The single next concrete step, specific enough to act on without re-asking.",
			},
			relevantFiles: {
				type: "array",
				items: { type: "string" },
				description:
					"Files most relevant to the current work, with role/line where useful.",
			},
		},
		additionalProperties: false,
	},
	readOnly: false,
	execute: executeUpdateWorkState,
};