#!/usr/bin/env bun

import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let passed = 0;
let failed = 0;

function check(name: string, condition: boolean): void {
	if (condition) {
		passed++;
		console.error(`  ok   ${name}`);
	} else {
		failed++;
		console.error(`  FAIL ${name}`);
	}
}

const out = mkdtempSync(join(tmpdir(), "svelka-cli-harness-test-"));
const run = spawnSync(
	"bun",
	[
		"scripts/cli-harness.ts",
		"--prompt",
		"Reply with exactly: pong",
		"--clis",
		"hermes",
		"--dry-run",
		"--out",
		out,
	],
	{ cwd: join(import.meta.dir, ".."), encoding: "utf8" },
);

check("Hermes is accepted as a harness CLI", run.status === 0);
const runDir = run.status === 0 ? readdirSync(out)[0] : undefined;
const summary = runDir
	? readFileSync(join(out, runDir, "summary.json"), "utf8")
	: "";
check(
	"Hermes dry-run uses script-safe one-shot mode",
	summary.includes('"hermes"') && summary.includes('"-z"'),
);

const opencodeOut = mkdtempSync(join(tmpdir(), "svelka-cli-harness-opencode-"));
const opencodeRun = spawnSync(
	"bun",
	[
		"scripts/cli-harness.ts",
		"--prompt",
		"pong",
		"--clis",
		"opencode",
		"--dry-run",
		"--out",
		opencodeOut,
	],
	{
		cwd: join(import.meta.dir, ".."),
		encoding: "utf8",
		env: { ...process.env, CLI_HARNESS_OPENCODE_BIN: "/bin/echo" },
	},
);
const opencodeDir = opencodeRun.status === 0 ? readdirSync(opencodeOut)[0] : undefined;
const opencodeSummary = opencodeDir
	? readFileSync(join(opencodeOut, opencodeDir, "summary.json"), "utf8")
	: "";
check(
	"OpenCode binary override selects the requested modern executable",
	opencodeSummary.includes('"/bin/echo"') && opencodeSummary.includes('"run"'),
);

const hermesOut = mkdtempSync(join(tmpdir(), "svelka-cli-harness-hermes-error-"));
const hermesFixture = join(import.meta.dir, "fixtures", "hermes-api-error.sh");
const hermesErrorRun = spawnSync(
	"bun",
	[
		"scripts/cli-harness.ts",
		"--prompt",
		"pong",
		"--clis",
		"hermes",
		"--out",
		hermesOut,
	],
	{
		cwd: join(import.meta.dir, ".."),
		encoding: "utf8",
		env: { ...process.env, CLI_HARNESS_HERMES_BIN: hermesFixture },
	},
);
const hermesErrorDir = readdirSync(hermesOut)[0];
const hermesErrorSummary = hermesErrorDir
	? readFileSync(join(hermesOut, hermesErrorDir, "summary.json"), "utf8")
	: "";
check(
	"Hermes textual API failure is not counted as success",
	hermesErrorRun.status === 1 && hermesErrorSummary.includes('"ok": false'),
);

const hermesEmptyOut = mkdtempSync(join(tmpdir(), "svelka-cli-harness-hermes-empty-"));
const hermesEmptyRun = spawnSync(
	"bun",
	[
		"scripts/cli-harness.ts",
		"--prompt",
		"pong",
		"--clis",
		"hermes",
		"--out",
		hermesEmptyOut,
	],
	{
		cwd: join(import.meta.dir, ".."),
		encoding: "utf8",
		env: { ...process.env, CLI_HARNESS_HERMES_BIN: "/usr/bin/true" },
	},
);
const hermesEmptyDir = readdirSync(hermesEmptyOut)[0];
const hermesEmptySummary = hermesEmptyDir
	? readFileSync(join(hermesEmptyOut, hermesEmptyDir, "summary.json"), "utf8")
	: "";
check(
	"Hermes empty response is not counted as success",
	hermesEmptyRun.status === 1 && hermesEmptySummary.includes('"ok": false'),
);

const cwdOut = mkdtempSync(join(tmpdir(), "svelka-cli-harness-cwd-"));
const cwdFixture = join(import.meta.dir, "fixtures", "svelka-cwd.ts");
const cwdCases = join(import.meta.dir, "cli-harness", "cases", "native-agent.jsonl");
const cwdRun = spawnSync(
	"bun",
	[
		"scripts/cli-harness.ts",
		"--cases",
		cwdCases,
		"--clis",
		"svelka",
		"--out",
		cwdOut,
	],
	{
		cwd: join(import.meta.dir, ".."),
		encoding: "utf8",
		env: { ...process.env, CLI_HARNESS_SVELKA_BIN: cwdFixture },
	},
);
const cwdRunDir = readdirSync(cwdOut)[0];
const cwdMeta = cwdRunDir
	? JSON.parse(
			readFileSync(
				join(cwdOut, cwdRunDir, "native-compile-check", "svelka.meta.json"),
				"utf8",
			),
		)
	: null;
const reportedDirs = cwdMeta ? JSON.parse(cwdMeta.answer) : null;
check(
	"agent CLI receives a PWD matching its isolated working directory",
	cwdRun.status === 1 &&
		reportedDirs?.cwd?.includes("cli-harness-agent-") &&
		realpathSync(reportedDirs?.pwd) === realpathSync(reportedDirs?.cwd),
);

const onlyOut = mkdtempSync(join(tmpdir(), "svelka-cli-harness-only-"));
const onlyRun = spawnSync(
	"bun",
	[
		"scripts/cli-harness.ts",
		"--cases",
		join(import.meta.dir, "cli-harness", "cases", "sample.jsonl"),
		"--clis",
		"svelka",
		"--only",
		"arith",
		"--dry-run",
		"--out",
		onlyOut,
	],
	{ cwd: join(import.meta.dir, ".."), encoding: "utf8" },
);
const onlyRunDir = readdirSync(onlyOut)[0];
const onlySummary = onlyRunDir
	? JSON.parse(readFileSync(join(onlyOut, onlyRunDir, "summary.json"), "utf8"))
	: null;
const onlyIds: string[] = onlySummary
	? ([...new Set(onlySummary.results.map((r: { caseId: string }) => r.caseId))] as string[])
	: [];
check(
	"--only keeps exactly the matched case and drops the rest",
	onlyRun.status === 0 && onlyIds.length === 1 && onlyIds[0] === "arith",
);

const onlyMissOut = mkdtempSync(join(tmpdir(), "svelka-cli-harness-onlymiss-"));
const onlyMissRun = spawnSync(
	"bun",
	[
		"scripts/cli-harness.ts",
		"--cases",
		join(import.meta.dir, "cli-harness", "cases", "sample.jsonl"),
		"--clis",
		"svelka",
		"--only",
		"no-such-case",
		"--dry-run",
		"--out",
		onlyMissOut,
	],
	{ cwd: join(import.meta.dir, ".."), encoding: "utf8" },
);
const onlyMissMsg = `${onlyMissRun.stdout ?? ""}${onlyMissRun.stderr ?? ""}`;
check(
	"--only with an unmatched id fails loudly with exit 2",
	onlyMissRun.status === 2 && onlyMissMsg.includes("no-such-case"),
);

// Concurrency must be real parallelism, not a cosmetic flag. Real CLIs add
// several seconds of spawn cost per unit, which swamps the sleep and makes the
// ratio noisy, so drive the harness with a stub binary that sleeps a fixed 2s:
// the only variable is whether the two case units overlap.
const concDir = mkdtempSync(join(tmpdir(), "svelka-cli-harness-conc-"));
const concCases = join(concDir, "cases.jsonl");
writeFileSync(
	concCases,
	`${JSON.stringify({ id: "s1", prompt: "sleep" })}\n${JSON.stringify({ id: "s2", prompt: "sleep" })}\n`,
);
const stubBin = join(concDir, "stub-svelka.sh");
writeFileSync(stubBin, "#!/bin/sh\nsleep 2\necho done\n", { mode: 0o755 });
const runConc = (extra: string[], outName: string) => {
	const t0 = Date.now();
	const r = spawnSync(
		"bun",
		[
			"scripts/cli-harness.ts",
			"--cases",
			concCases,
			"--clis",
			"svelka",
			...extra,
			"--out",
			join(concDir, outName),
		],
		{
			cwd: join(import.meta.dir, ".."),
			encoding: "utf8",
			timeout: 120000,
			env: { ...process.env, CLI_HARNESS_SVELKA_BIN: stubBin },
		},
	);
	return { status: r.status, wallMs: Date.now() - t0 };
};
const serialRun = runConc([], "out-serial");
const parallelRun = runConc(["--concurrency", "2"], "out-parallel");
const speedup = serialRun.wallMs / parallelRun.wallMs;
check(
	"--concurrency 2 overlaps case execution (faster than the serial run)",
	serialRun.status === 0 && parallelRun.status === 0 && speedup > 1.3,
);
console.error(
	`  info concurrency: serial=${serialRun.wallMs}ms parallel=${parallelRun.wallMs}ms speedup=${speedup.toFixed(2)}x`,
);

console.error(`smoke-cli-harness: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
