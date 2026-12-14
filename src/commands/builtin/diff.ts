import type { LocalCommand } from "../types.ts";
import { runSafe, clip, colorizeDiff } from "./git-shared.ts";
import { parseUnifiedDiff, applyHunks } from "./git-apply.ts";

const CLIP_LINES = 500;

/**
 * /diff — colourised git diff.
 *
 *   /diff [--staged|--cached] [--no-color]
 *   /diff hunks            list hunks with indexes + previews (for accept)
 *   /diff accept <idx>...  apply only the listed hunk index(es) to the working tree
 *   /diff accept --all     apply every hunk
 */
export const diffCommand: LocalCommand = {
	type: "local",
	name: "diff",
	description:
		"git diff, colourised. Subcommands: hunks (list), accept <idx>... (apply selected hunks).",
	async execute(input, ctx) {
		const argv = ["git", "diff"];
		if (input.args.includes("--staged") || input.args.includes("--cached")) {
			argv.push("--staged");
		}
		const staged = input.args.includes("--staged") || input.args.includes("--cached");
		const diffResult = runSafe(argv, ctx.cwd);
		const raw = diffResult.stdout;

		// Subcommand: accept selected hunks.
		if (input.args[0] === "accept") {
			const rest = input.args.slice(1);
			if (rest.length === 0) {
				return {
					content:
						"Usage: /diff accept <hunkIndex>...  (or --all)\n" +
						"List indexes first with /diff hunks.",
					isError: true,
				};
			}
			if (staged) {
				return {
					content:
						"`/diff accept` applies to the working tree. Use `git apply --cached` for a staged target.",
					isError: true,
				};
			}
			const parsed = parseUnifiedDiff(raw);
			let indexes: number[];
			if (rest.includes("--all")) {
				indexes = parsed.hunks.map((h) => h.index);
			} else {
				indexes = rest
					.flatMap((s) => s.split(","))
					.map(Number)
					.filter((n) => Number.isFinite(n) && n >= 0 && n < parsed.hunks.length);
			}
			if (indexes.length === 0) {
				return { content: "No valid hunk indexes given.", isError: true };
			}
			const res = applyHunks(ctx.cwd, raw, [...new Set(indexes)]);
			return {
				content: res.ok
					? `Applied ${indexes.length} hunk(s).\n${res.output}`
					: `Failed to apply: ${res.output}`,
				isError: !res.ok,
			};
		}

		// Subcommand: list hunks.
		if (input.args[0] === "hunks") {
			const parsed = parseUnifiedDiff(raw);
			if (parsed.hunks.length === 0) {
				return { content: "(no hunks)" };
			}
			const lines: string[] = [`${parsed.hunks.length} hunk(s):`];
			for (const h of parsed.hunks) {
				lines.push(`\n  [${h.index}] ${h.path} @${h.newStart}`);
				for (const pl of h.preview.split("\n")) {
					lines.push(`    ${pl}`);
				}
			}
			lines.push(
				"\nApply a subset: /diff accept 0 2   (or --all).",
			);
			return { content: lines.join("\n") };
		}

		// Default: plain colourised diff.
		const noColor = input.args.includes("--no-color");
		const out = noColor ? raw.trim() || "(no diff)" : colorizeDiff(raw);
		return {
			content: clip(out, CLIP_LINES),
			isError: diffResult.exitCode !== 0,
		};
	},
};
