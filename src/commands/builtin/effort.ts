import type { LocalCommand } from "../types.ts";
import {
	EFFORT_LEVELS,
	isValidEffort,
	effortDescription,
	type EffortLevel,
} from "../../agent/ultrathink.ts";

// /effort [level], show or set the reasoning effort level.
// Mutates process.env.SVELKA_EFFORT at runtime (real set, not fake report).
// Workers (Zeus/Fleet/Nest/Workflow) inherit this level for the rest of the session.
export const effortCommand: LocalCommand = {
	type: "local",
	name: "effort",
	description:
		"Show or set reasoning effort (low | medium | high | max | ultracode). Affects model reasoning depth, token budget, and workflow worker intensity.",
	interactiveOnly: false,
	async execute(input) {
		const arg = input.args[0]?.trim().toLowerCase();
		const current: EffortLevel = isValidEffort(
			process.env.SVELKA_EFFORT?.trim().toLowerCase() ?? "",
		)
			? (process.env.SVELKA_EFFORT!.trim().toLowerCase() as EffortLevel)
			: "medium";

		if (!arg) {
			// Show current
			const work = process.env.SVELKA_EFFORT
				? `Current: **${current}**. ${effortDescription(current)}`
				: `Default: **${current}** (no SVELKA_EFFORT set). ${effortDescription(current)}`;
			return {
				content:
					`${work}\n\n` +
					`\`/effort <${EFFORT_LEVELS.join("|")}>\` to change for this session.\n` +
					`Tip: use "overthink" in your prompt for per-request high effort + x3 token budget.`,
			};
		}

		if (!isValidEffort(arg)) {
			return {
				content: `Invalid: "${arg}". Valid: ${EFFORT_LEVELS.join(", ")}.`,
				isError: true,
			};
		}

		// Actually set the env for this session
		process.env.SVELKA_EFFORT = arg;

		const effects: string[] = [];
		if (arg === "max")
			effects.push("Zeus/Fleet workers run with [OVERSEE MODE] prefix");
		if (arg === "high")
			effects.push("Zeus/Fleet workers run with [OVERTHINK MODE] prefix");
		if (arg === "ultracode")
			effects.push(
				"Zeus/Fleet workers run with [OVERSEE MODE] prefix, 32K thinking budget",
			);
		if (arg === "low") effects.push("Minimal token usage, fastest response");

		return {
			content:
				`Effort set to **${arg}**. ${effortDescription(arg)}.` +
				(effects.length > 0 ? `\nEffects: ${effects.join("; ")}.` : ""),
		};
	},
};
