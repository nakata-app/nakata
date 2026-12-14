import type { PromptCommand } from "../types.ts";
import { buildWorkflowPrompt } from "../../director/workflow.ts";
import { effortWorkerPrefix } from "../../agent/ultrathink.ts";

// /workflow <goal> [--pattern <name>], dynamic multi-stage orchestration.
//
// Expands into a brief that tells the Director to:
//   1. PLAN: decompose the goal into an ordered pipeline of stages (MAP stages
//      fan Zeus workers out in parallel, REDUCE stages are synthesis steps).
//   2. EXECUTE: run the stages in order, carrying each stage's distilled output
//      into the next.
//   3. SYNTHESIZE: emit a final deliverable.
//
// Patterns: code-review, research, implement, audit, general.
// Workers inherit SVELKA_EFFORT so the pipeline matches the Director's depth.
//
// Unlike /ultracode (a fixed five-discipline review), the pipeline shape here is
// designed by the Director at runtime from the goal (or preset via --pattern).
// Prompt-type command: it injects the brief into the normal agent loop, which
// already has the Zeus dispatch tool. No extra infra needed.

export const workflowCommand: PromptCommand = {
	type: "prompt",
	name: "workflow",
	description:
		"Dynamic multi-stage orchestration: the Director decomposes your goal into a pipeline of stages, fans Zeus workers out in parallel per stage, then synthesises a final result. Supports --pattern code-review|research|implement|audit|general.",
	async execute(input) {
		const raw = input.args.join(" ");
		// Parse --pattern <name> flag
		const patternMatch = /--pattern\s+(\S+)/i.exec(raw);
		const patternName = patternMatch?.[1]?.toLowerCase();
		const goal = raw.replace(/--pattern\s+\S+/i, "").trim();
		const effort = effortWorkerPrefix(goal);
		return { prompt: buildWorkflowPrompt(goal, patternName, effort || undefined), reasoningEffort: "ultracode" };
	},
};
