import type { PromptCommand } from "../types.ts";
import { buildUltracodePrompt } from "../../director/ultracode.ts";
import { effortWorkerPrefix } from "../../agent/ultrathink.ts";

// /ultracode <task>, adversarial multi-reviewer mode.
//
// Expands into a structured brief that tells the Director to:
//   1. Dispatch five Zeus workers in parallel (scout, reviewer, tester, linter,
//      verifier), each with an adversarial mandate tailored to the task.
//   2. Synthesise their findings into a verdict (APPROVED / NEEDS CHANGES /
//      BLOCKED) with a numbered action list.
//
// Workers inherit the current SVELKA_EFFORT level so the whole pipeline
// thinks at the same depth (overthink → [OVERSEE MODE] prefix, etc.).
//
// This is a prompt-type command: it injects a brief into the normal agent loop,
// which already has the Zeus dispatch tool available. No extra infra needed.

export const ultracodeCommand: PromptCommand = {
	type: "prompt",
	name: "ultracode",
	description:
		"Adversarial multi-reviewer mode: dispatches parallel Zeus workers (scout, reviewer, tester, linter, verifier) to audit the task, then synthesises a verdict with a concrete action list.",
	async execute(input) {
		const prompt = input.args.join(" ");
		const effort = effortWorkerPrefix(prompt);
		return { prompt: buildUltracodePrompt(prompt, effort || undefined), reasoningEffort: "ultracode" };
	},
};
