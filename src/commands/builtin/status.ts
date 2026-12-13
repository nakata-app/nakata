import { detectProviderType } from "../../provider/index.ts";
import type { ProviderType } from "../../types/core.ts";
import type { LocalCommand } from "../types.ts";
import { SVELKA_VERSION } from "../../version.ts";
import { DEFAULT_THRESHOLD_TOKENS } from "../../agent/compaction.ts";
import { loadUsage } from "../../session/usage.ts";
import { getTrialWarning } from "../../license/trial-warnings.ts";
import { loadWorkState, renderWorkState } from "../../agent/workstate.ts";

function wireForType(type: ProviderType): string {
	return type === "anthropic" || type === "minimax" ? "anthropic" : "openai";
}

function keyEnvForType(type: ProviderType): string | null {
	switch (type) {
		case "anthropic":
			return "ANTHROPIC_API_KEY";
		case "deepseek":
			return "DEEPSEEK_API_KEY";
		case "minimax":
			return "MINIMAX_API_KEY";
		case "openai":
			return "OPENAI_API_KEY";
		default:
			return null;
	}
}

export const statusCommand: LocalCommand = {
	type: "local",
	name: "status",
	description: "Show session status (model, cwd, tools, session file).",
	async execute(_input, ctx) {
		const providerType = detectProviderType(ctx.model);
		const wire = wireForType(providerType);
		const keyEnv = keyEnvForType(providerType);
		const keyStatus = keyEnv
			? process.env[keyEnv]
				? "set"
				: `MISSING (${keyEnv})`
			: "n/a";

		const usage = loadUsage(ctx.cwd, ctx.sessionId);
		const used = Math.min(usage.context, DEFAULT_THRESHOLD_TOKENS);
		const contextPct = Math.max(0, Math.round((1 - used / DEFAULT_THRESHOLD_TOKENS) * 100));
		const mode = ctx.permissions?.mode ?? "default";
		const trialLine = getTrialWarning(undefined, undefined, { startTrial: false }).line;
		const rows = [
			`Model:                ${ctx.model}`,
			`Provider:             ${providerType} (${wire} wire, key ${keyStatus})`,
			`Directory:            ${ctx.cwd}`,
			`Permissions:          ${mode}`,
			`License / free use:   ${trialLine}`,
			`Tools / commands:     ${ctx.toolNames.length} / ${ctx.commands.length}`,
			`Session:              ${ctx.sessionId}`,
			`Context window:       ${contextPct}% left (${Math.round(used / 1000)}K used / ${Math.round(DEFAULT_THRESHOLD_TOKENS / 1000)}K)`,
		];
		const width = Math.max(79, ...rows.map((r) => r.length + 4));
		const border = "─".repeat(width - 2);
		const line = (value = "") => `│ ${value.padEnd(width - 4)} │`;
		const workState = renderWorkState(loadWorkState(ctx.cwd));
		const workStateBlock = workState === "(no work state recorded yet)"
			? []
			: ["", "Work State", workState];
		return { content: [`╭${border}╮`, line(`>_ Nakata (v${SVELKA_VERSION})`), line(), ...rows.map(line), ...workStateBlock.map(line), `╰${border}╯`].join("\n") };
	},
};
