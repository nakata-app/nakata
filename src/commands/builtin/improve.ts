import type { LocalCommand } from "../types.ts";

export const improveCommand: LocalCommand = {
	type: "local",
	name: "improve",
	description: "Run two isolated development candidates with bounded repair, executed checks, independent review, and evidence-based learning. Usage: /improve <goal>",
	async execute(input, ctx) {
		const goal = input.args.join(" ").trim();
		if (!goal) return { content: "Usage: /improve <concrete improvement goal>", isError: true };
		if (goal.length > 4000) return { content: "Improvement goal is capped at 4000 characters.", isError: true };
		try {
			const { runDevelopmentLoop } = await import("../../harness/development-loop.ts");
			const report = await runDevelopmentLoop({ cwd: ctx.cwd, goal, model: ctx.model, onProgress: ctx.onProgress });
			return {
				content: [
					`Development loop ${report.status}.`, report.reason,
					...report.candidates.map(c => `Candidate ${c.index + 1}: ${c.status} after ${c.rounds} round(s). ${c.reason}\nWorktree: ${c.worktree}`),
					report.lessonPath ? `Verified evidence: ${report.lessonPath}` : "",
					`Report: ${report.reportPath}`,
				].filter(Boolean).join("\n"),
				isError: report.status !== "accepted",
			};
		} catch (error) {
			return { content: `/improve stopped: ${error instanceof Error ? error.message : String(error)}`, isError: true };
		}
	},
};
