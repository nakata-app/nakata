import type { LocalCommand } from "../types.ts";
import { runSafe } from "./git-shared.ts";
import { SVELKA_VERSION } from "../../version.ts";

export const releaseNotesCommand: LocalCommand = {
	type: "local",
	name: "release-notes",
	description: "Show recent Nakata changes from git history.",
	async execute(input, ctx) {
		const version = SVELKA_VERSION;

		// Try to get recent commits from git
		const n = Math.min(
			20,
			Math.max(1, Number.parseInt(input.args[0] ?? "10", 10) || 10),
		);
		const result = runSafe(
			["git", "log", "--oneline", "--no-decorate", `-${n}`],
			ctx.cwd,
		);

		const lines = [`Nakata ${version} release notes`, ""];
		if (result.exitCode === 0 && result.stdout.trim()) {
			lines.push("Recent changes:");
			for (const line of result.stdout.trim().split("\n")) {
				lines.push(`  ${line}`);
			}
		} else {
			// Fallback when not in a git repo or no commits
			lines.push("No git history available in this directory.");
			lines.push(
				"For full release notes, see: https://github.com/nakata-app/svelka",
			);
		}
		return { content: lines.join("\n") };
	},
};
