import type { LocalCommand } from "../types.ts";
import type { SourceTarget } from "../../security/source.ts";

export interface ParsedSecurityArgs {
	live: boolean;
	targetUrl?: string;
	mode: "standard" | "deep";
	target: SourceTarget;
	maxCostUsd?: number;
	dryRun: boolean;
	error?: string;
}

export function parseSecurityArgs(args: string[]): ParsedSecurityArgs {
	const targetUrl = args.find((arg) => arg.startsWith("http://") || arg.startsWith("https://"));
	const diffIndex = args.indexOf("--diff");
	const headIndex = args.indexOf("--head");
	if (diffIndex !== -1 && args.includes("--working-tree")) {
		return {
			live: false,
			mode: "standard",
			target: "repository",
			dryRun: false,
			error: "--diff and --working-tree are mutually exclusive.",
		};
	}
	if (diffIndex !== -1 && (!args[diffIndex + 1] || args[diffIndex + 1]!.startsWith("--"))) {
		return {
			live: false,
			mode: "standard",
			target: "repository",
			dryRun: false,
			error: "--diff requires a base revision.",
		};
	}
	if (headIndex !== -1 && diffIndex === -1) {
		return {
			live: false,
			mode: "standard",
			target: "repository",
			dryRun: false,
			error: "--head requires --diff.",
		};
	}
	if (headIndex !== -1 && (!args[headIndex + 1] || args[headIndex + 1]!.startsWith("--"))) {
		return {
			live: false,
			mode: "standard",
			target: "repository",
			dryRun: false,
			error: "--head requires a revision.",
		};
	}
	const target: SourceTarget = diffIndex !== -1
		? { base: args[diffIndex + 1]!, head: headIndex === -1 ? "HEAD" : args[headIndex + 1] }
		: args.includes("--working-tree") ? "working-tree" : "repository";
	const maxCostIndex = args.indexOf("--max-cost");
	let maxCostUsd: number | undefined;
	if (maxCostIndex !== -1) {
		maxCostUsd = Number(args[maxCostIndex + 1]);
		if (!Number.isFinite(maxCostUsd) || maxCostUsd <= 0) {
			return {
				live: false,
				mode: "standard",
				target: "repository",
				dryRun: false,
				error: "--max-cost requires a positive number.",
			};
		}
	}

	return {
		live: args.includes("--live") || targetUrl !== undefined,
		...(targetUrl === undefined ? {} : { targetUrl }),
		mode: args.includes("--deep") ? "deep" : "standard",
		target,
		...(maxCostUsd === undefined ? {} : { maxCostUsd }),
		dryRun: args.includes("--dry-run"),
	};
}

export const securityCommand: LocalCommand = {
	type: "local",
	name: "security",
	description:
		"White-box source security scan with optional Hermes live validation. Add --live to probe a dev server or pass an authorized URL.",
	async execute(input, ctx) {
		if (input.args.includes("--help") || input.args.includes("-h")) {
			return {
				content: [
					"Usage: /security [url] [--live] [--deep] [--working-tree | --diff base --head ref] [--max-cost usd] [--dry-run]",
					"  default         Full repository source scan; no HTTP requests.",
					"  --working-tree  Scan staged and unstaged changes against HEAD.",
					"  --diff base     Scan committed changes from base to --head (default HEAD).",
					"  --deep          Broader multi-pass source scan.",
					"  --live          Start the dev server and validate it with Hermes.",
					"  url             Authorized target URL; also enables live validation.",
					"  --max-cost usd  Stop source scanning near the estimated USD budget.",
					"  --dry-run       Check source inputs only; no dev server, model scan, or HTTP requests.",
					"",
					"Examples:",
					"  /security",
					"  /security --working-tree --max-cost 2",
					"  /security --diff origin/main --head HEAD",
					"  /security --deep",
					"  /security --live",
					"  /security https://nakata.app/",
				].join("\n"),
			};
		}

		const parsed = parseSecurityArgs(input.args);
		if (parsed.error) return { content: parsed.error, isError: true };

		try {
			const { runSecurityScan } = await import("../../security/scanner.ts");
			const result = await runSecurityScan({
				projectDir: ctx.cwd,
				targetUrl: parsed.targetUrl,
				live: parsed.live,
				dryRun: parsed.dryRun,
				mode: parsed.mode,
				sourceTarget: parsed.target,
				sourceModel: ctx.model,
				maxCostUsd: parsed.maxCostUsd,
				maxTurns: 20,
			});
			return { content: result.summary };
		} catch (error) {
			return {
				content: `Security scan failed: ${error instanceof Error ? error.message : String(error)}`,
				isError: true,
			};
		}
	},
};
