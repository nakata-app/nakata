import type { LocalCommand } from "../types.ts";
import { runSafe, clip } from "./git-shared.ts";

const CLIP_LINES = 400;

/**
 * Pull the numbers out of `bun test` / smoke battery output so the result
 * carries a one-line summary up front instead of burying the counts in the
 * clipped body. Returns null when the output has no recognizable totals
 * (e.g. a custom command like typecheck), in which case the caller keeps
 * the plain head + body shape.
 */
export function summarizeTestOutput(stdout: string): string | null {
	const last = (re: RegExp): string | undefined => {
		let found: string | undefined;
		for (const line of stdout.split("\n")) {
			const m = re.exec(line);
			if (m?.[1] !== undefined) found = m[1];
		}
		return found;
	};
	// "pass"/"fail" with no "ed" suffix: bun totals read "30 pass" while
	// smoke per-suite lines read "36 passed" and must not match here.
	const pass = last(/(\d+) pass(?!ed)/);
	const fail = last(/(\d+) fail(?!ed)/);
	if (pass === undefined && fail === undefined) {
		const suitesOnly = last(/(\d+\/\d+) suites passed/);
		if (suitesOnly === undefined) return null;
	}
	const ran = /Ran (\d+) tests across (\d+) files/.exec(stdout);
	const suites = last(/(\d+\/\d+) suites passed/);
	const failedSuites: string[] = [];
	for (const line of stdout.split("\n")) {
		const m = /^\s*✗\s+(\S+)/.exec(line);
		if (m?.[1]) failedSuites.push(m[1]);
	}
	const parts: string[] = [];
	if (pass !== undefined || fail !== undefined) {
		let counts = `${pass ?? 0} pass, ${fail ?? 0} fail`;
		const skip = last(/(\d+) skip/);
		if (skip !== undefined && skip !== "0") counts += `, ${skip} skip`;
		parts.push(ran ? `${counts} across ${ran[2]} files (${ran[1]} tests)` : counts);
	}
	if (suites !== undefined) parts.push(`smoke ${suites} suites`);
	if (failedSuites.length > 0) parts.push(`failed: ${failedSuites.join(", ")}`);
	return parts.length > 0 ? `Summary: ${parts.join("; ")}` : null;
}

/**
 * /test — run the project test suite and report pass/fail (TDD loop helper).
 *
 *   /test            run `bun run test` (the repo's test-all script)
 *   /test watch      run `bun test` directly (fast, no pre-script)
 *   /test <cmd...>   run a custom command verbatim, e.g. /test bun run test:live
 *
 * Gives the agent a one-word answer to "did my change break anything?" so it can
 * iterate red→green without a human watching. Output is clipped to 400 lines.
 */
export const testCommand: LocalCommand = {
	type: "local",
	name: "test",
	description:
		"Run the project test suite and report pass/fail. /test watch runs bun test directly; /test <cmd> runs a custom command.",
	async execute(input, ctx) {
		const sub = input.args[0];
		let argv: string[];
		if (!sub) {
			argv = ["bun", "run", "test"];
		} else if (sub === "watch") {
			argv = ["bun", "test"];
		} else if (sub === "--help" || sub === "-h") {
			return {
				content: [
					"Usage: /test [watch | <cmd...>]",
					"  (none)       run `bun run test` (the repo test script).",
					"  watch        run `bun test` directly (no pre-script).",
					"  <cmd...>     run a custom command verbatim, e.g. /test bun run typecheck",
					"",
					"Exit code and clipped output are returned so the agent can",
					"loop red→green: change code, run /test, read result, repeat.",
				].join("\n"),
			};
		} else {
			// Custom command: everything after /test is the full argv.
			argv = input.args.slice(0);
		}

		const started = Date.now();
		const result = runSafe(argv, ctx.cwd);
		const ms = Date.now() - started;
		const ok = result.exitCode === 0;
		const head = ok
			? `✓ tests passed (${argv.join(" ")} in ${ms}ms)`
			: `✗ tests FAILED (${argv.join(" ")} exit ${result.exitCode}, ${ms}ms)`;
		const summary = summarizeTestOutput(result.stdout);
		const body = clip(result.stdout.trim(), CLIP_LINES);
		return { content: summary ? `${head}\n${summary}\n\n${body}` : `${head}\n\n${body}`, isError: !ok };
	},
};
