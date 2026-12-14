#!/usr/bin/env bun
// Smoke: --best-of-n parse guards + pure ranking + child argv strip.
// Hermetic: no model, no network. Orchestrator path is only checked for
// "requires git" / flag errors that exit before spawn.

import { spawnSync } from "node:child_process";
import {
	BEST_OF_N_MAX,
	BEST_OF_N_MIN,
	type BestOfCandidate,
	buildChildArgv,
	parseBestOfN,
	pickBestCandidate,
} from "../src/cli/best-of-n.ts";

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

const ENTRY = new URL("../bin/svelka.ts", import.meta.url).pathname;
const HERMETIC_ENV = {
	...process.env,
	SVELKA_MEMORY_PER_TURN: "0",
	SVELKA_MEMORY_WRITEBACK: "0",
	SVELKA_MEMORY_FEEDBACK: "0",
};

function run(args: string[]): { code: number; stderr: string } {
	const r = spawnSync("bun", [ENTRY, "-p", "hi", ...args], {
		encoding: "utf8",
		env: HERMETIC_ENV,
		stdio: ["ignore", "pipe", "pipe"],
	});
	return { code: r.status ?? -1, stderr: r.stderr ?? "" };
}

// ── parseBestOfN ─────────────────────────────────────────────────────────────
{
	check("absent flag → n null", parseBestOfN(["-p", "x"]).kind === "ok" && (parseBestOfN(["-p", "x"]) as { n: null }).n === null);
	const two = parseBestOfN(["--best-of-n", "2"]);
	check("N=2 ok", two.kind === "ok" && two.n === 2);
	const eq = parseBestOfN(["--best-of-n=3"]);
	check("N=3 equals form ok", eq.kind === "ok" && eq.n === 3);
	const one = parseBestOfN(["--best-of-n", "1"]);
	check("N=1 rejected", one.kind === "error");
	check(
		"N=1 message names min",
		one.kind === "error" && one.message.includes(String(BEST_OF_N_MIN)),
	);
	const big = parseBestOfN(["--best-of-n", String(BEST_OF_N_MAX + 1)]);
	check("N>max rejected", big.kind === "error");
	check(
		"N>max message names cap",
		big.kind === "error" && big.message.includes(String(BEST_OF_N_MAX)),
	);
	const bad = parseBestOfN(["--best-of-n", "x"]);
	check("non-integer rejected", bad.kind === "error");
	const miss = parseBestOfN(["--best-of-n"]);
	check("missing value rejected", miss.kind === "error");
	const flagAsVal = parseBestOfN(["--best-of-n", "--model"]);
	check("next-flag-as-value rejected", flagAsVal.kind === "error");
}

// ── buildChildArgv ───────────────────────────────────────────────────────────
{
	const child = buildChildArgv(
		["--best-of-n", "3", "--model", "deepseek-v4-flash", "-p", "old", "--output-format", "text"],
		"resolved prompt",
	);
	check("child strips --best-of-n", !child.includes("--best-of-n") && !child.includes("3"));
	check("child forces json output", child.includes("--output-format") && child.includes("json"));
	check("child keeps --model", child.includes("--model") && child.includes("deepseek-v4-flash"));
	check("child uses resolved prompt", child.includes("-p") && child.includes("resolved prompt"));
	check("child drops old -p value", !child.includes("old"));
	const eqForm = buildChildArgv(["--best-of-n=4", "-p", "x"], "y");
	check("child strips equals form", !eqForm.some((a) => a.startsWith("--best-of-n")));
}

// ── pickBestCandidate ────────────────────────────────────────────────────────
{
	const base = (over: Partial<BestOfCandidate>): BestOfCandidate => ({
		index: 0,
		exitCode: 1,
		isError: true,
		result: "",
		sessionId: "",
		worktreePath: "/tmp/x",
		branch: "b",
		rawStdout: "",
		stderrTail: "",
		...over,
	});
	const winner = pickBestCandidate([
		base({ index: 0, exitCode: 1, isError: true, result: "long fail text here" }),
		base({ index: 1, exitCode: 0, isError: false, result: "ok short" }),
		base({ index: 2, exitCode: 0, isError: false, result: "ok much longer success text" }),
	]);
	check("prefers success over fail", winner.index === 2);
	check("among success prefers longer result", winner.index === 2);

	const firstSuccess = pickBestCandidate([
		base({ index: 0, exitCode: 0, isError: false, result: "same" }),
		base({ index: 1, exitCode: 0, isError: false, result: "same" }),
	]);
	check("stable tiebreak lower index", firstSuccess.index === 0);

	const soft = pickBestCandidate([
		base({ index: 0, exitCode: 3, isError: true, result: "err" }),
		base({ index: 1, exitCode: 2, isError: false, result: "soft" }),
	]);
	check("prefers non-error even if exit non-zero", soft.index === 1);
}

// ── CLI guards (exit 2, no provider) ─────────────────────────────────────────
{
	const r = run(["--best-of-n", "1"]);
	check("CLI N=1 exits 2", r.code === 2);
	check("CLI N=1 explains min", r.stderr.includes(String(BEST_OF_N_MIN)));
}
{
	const r = run(["--best-of-n", "99"]);
	check("CLI N=99 exits 2", r.code === 2);
	check("CLI N=99 explains cap", r.stderr.includes(String(BEST_OF_N_MAX)));
}
{
	const r = run(["--best-of-n"]);
	check("CLI missing N exits 2", r.code === 2);
}
{
	const r = run(["--best-of-n", "2", "--auto-resume"]);
	// May fail at git or auto-resume depending on order; either way not exit 0 with a model call.
	// auto-resume is checked after prompt resolve when bestOfN is set → exit 2 with combine message.
	check(
		"CLI best-of-n + auto-resume exits 2",
		r.code === 2 && r.stderr.includes("auto-resume"),
	);
}
{
	const r = spawnSync("bun", [ENTRY, "-h"], {
		encoding: "utf8",
		env: HERMETIC_ENV,
		stdio: ["ignore", "pipe", "pipe"],
	});
	const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
	check("help lists --best-of-n", out.includes("--best-of-n"));
	check("help mentions worktrees", out.toLowerCase().includes("worktree"));
}

// No em-dash in module surface strings we own.
{
	const r = run(["--best-of-n", "1"]);
	check("error has no em-dash", !r.stderr.includes("\u2014") && !r.stderr.includes("\u2013"));
}

console.error(`\nbest-of-n: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
