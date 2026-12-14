import type { LocalCommand } from "../types.ts";
import { isValidEffort, type EffortLevel } from "../../agent/ultrathink.ts";

export const modelCommand: LocalCommand = {
	type: "local",
	name: "model",
	description: "Show the current model and effort (set with --model / SVELKA_MODEL).",
	async execute(input, ctx) {
		const effort: EffortLevel = isValidEffort(
			process.env.SVELKA_EFFORT?.trim().toLowerCase() ?? "",
		)
			? (process.env.SVELKA_EFFORT!.trim().toLowerCase() as EffortLevel)
			: "medium";
		if (input.args.length > 0) {
			return {
				content:
					`Current model: ${ctx.model} · effort: ${effort}. ` +
					`Changing the model at runtime needs the interactive REPL; ` +
					`in headless set it with --model or SVELKA_MODEL.`,
			};
		}
		return { content: `Current model: ${ctx.model} · effort: ${effort}` };
	},
};
