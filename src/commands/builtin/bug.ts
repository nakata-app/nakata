import type { LocalCommand } from "../types.ts";
import { SVELKA_VERSION } from "../../version.ts";

const BUG_REPORT_URL = "https://github.com/nakata-app/svelka/issues/new?template=bug_report.md";

export const bugCommand: LocalCommand = {
	type: "local",
	name: "bug",
	description: "Open a bug report for Nakata.",
	async execute(input, ctx) {
		const title = input.args.join(" ").trim();

		// Build a pre-filled URL when a title was provided
		let url = BUG_REPORT_URL;
		if (title) {
			url += `&title=${encodeURIComponent(title)}`;
		}

		const lines = [
			"To report a bug, open this URL in your browser:",
			"",
			`  ${url}`,
			"",
			"Or include the following diagnostics in your report:",
			`  nakata version : ${SVELKA_VERSION}`,
			`  model          : ${ctx.model}`,
			`  cwd            : ${ctx.cwd}`,
			`  bun            : ${process.versions.bun ?? "n/a"}`,
		];
		return { content: lines.join("\n") };
	},
};
