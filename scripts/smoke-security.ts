// Smoke: the hybrid /security contract. Hermetic: all source/live scanners are
// fakes, so this suite never loads credentials, a model, or a target URL.

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSecurityArgs } from "../src/commands/builtin/security.ts";
import { runSecurityScan } from "../src/security/scanner.ts";
import type { SourceScanResult } from "../src/security/source.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

const defaults = parseSecurityArgs([]);
check("default scan is source-only", defaults.live === false && defaults.mode === "standard");
check("default scan covers the repository", defaults.target === "repository");

const explicitUrl = parseSecurityArgs(["https://example.test"]);
check("a positional URL explicitly enables live validation", explicitUrl.live === true && explicitUrl.targetUrl === "https://example.test");

const workingTree = parseSecurityArgs(["--working-tree", "--deep", "--max-cost", "3.5"]);
check(
	"working-tree, deep mode, and max cost parse",
	workingTree.target === "working-tree" && workingTree.mode === "deep" && workingTree.maxCostUsd === 3.5,
);

const diff = parseSecurityArgs(["--diff", "origin/main", "--head", "feature"]);
check(
	"diff base and head parse as a source target",
	JSON.stringify(diff.target) === JSON.stringify({ base: "origin/main", head: "feature" }),
);

const invalidCost = parseSecurityArgs(["--max-cost", "nope"]);
check("invalid max cost is rejected", invalidCost.error?.includes("--max-cost") === true);
check("--head without --diff is rejected", parseSecurityArgs(["--head", "feature"]).error?.includes("--diff") === true);
check("--head without a revision is rejected", parseSecurityArgs(["--diff", "main", "--head"]).error?.includes("revision") === true);

const root = mkdtempSync(join(tmpdir(), "svelka-security-smoke-"));
const source: SourceScanResult = {
	findings: 1,
	coverage: "complete",
	reportPath: join(root, "source-report.md"),
	scanDir: join(root, "source"),
	costUsd: 0.42,
	dryRun: false,
};

let liveCalls = 0;
let extractCalls = 0;
let sourceModel = "";
const extract = () => {
	extractCalls++;
	return { framework: "test", routes: [], authPatterns: [], vulnHints: [] };
};
const sourceOnly = await runSecurityScan(
	{ projectDir: root, outputDir: join(root, "run-source-only"), sourceModel: "test-security-model" },
	{
		extractProject: extract,
		runSourceScan: async (config) => {
			sourceModel = config.model ?? "";
			return source;
		},
		runHermes: async () => {
			liveCalls++;
			throw new Error("must not run");
		},
		startDevServer: async () => null,
	},
);
check("source scanner always runs", sourceOnly.source.findings === 1);
check("scanner forwards the selected Nakata model to the native engine", sourceModel === "test-security-model");
check("Hermes does not run without explicit live authorization", liveCalls === 0 && sourceOnly.hermes === null);
check("source-only scan does not run the live route extractor", extractCalls === 0 && sourceOnly.extract === null);
check("combined report is persisted", existsSync(sourceOnly.reportPath));
check(
	"combined report records source findings",
	readFileSync(sourceOnly.reportPath, "utf8").includes("Source findings: 1"),
);

const hybrid = await runSecurityScan(
	{
		projectDir: root,
		outputDir: join(root, "run-hybrid"),
		targetUrl: "https://example.test",
		live: true,
	},
	{
		extractProject: extract,
		runSourceScan: async () => source,
		runHermes: async () => {
			liveCalls++;
			return {
				findings: 2,
				skipped: 1,
				appType: "web",
				reportMd: "# Live findings",
				reportJson: { findings: 2 },
				rawOutput: "",
				reportPath: join(root, "live-report.md"),
			};
		},
		startDevServer: async () => null,
	},
);
check("explicit live mode runs Hermes after source scan", hybrid.hermes?.findings === 2 && liveCalls === 1);
check("explicit live mode runs the route extractor once", extractCalls === 1 && hybrid.extract?.framework === "test");
check(
	"combined report records both engines",
	readFileSync(hybrid.reportPath, "utf8").includes("Live findings: 2"),
);

let surfacedFailure = false;
try {
	await runSecurityScan(
		{ projectDir: root, outputDir: join(root, "run-failure") },
		{
			extractProject: extract,
			runSourceScan: async () => {
				throw new Error("source scanner failed");
			},
			runHermes: async () => {
				throw new Error("must not run");
			},
			startDevServer: async () => null,
		},
	);
} catch (error) {
	surfacedFailure = error instanceof Error && error.message.includes("source scanner failed");
}
check("scanner failures cannot become a false clean result", surfacedFailure);

let dryRunSideEffects = 0;
await runSecurityScan(
	{
		projectDir: root,
		outputDir: join(root, "run-dry"),
		live: true,
		dryRun: true,
	},
	{
		extractProject: extract,
		runSourceScan: async () => ({ ...source, dryRun: true }),
		runHermes: async () => {
			dryRunSideEffects++;
			throw new Error("must not run");
		},
		startDevServer: async () => {
			dryRunSideEffects++;
			return null;
		},
	},
);
check("dry-run never starts a dev server, extractor, or Hermes", dryRunSideEffects === 0 && extractCalls === 1);

rmSync(root, { recursive: true, force: true });
console.error(`\nsmoke-security: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
