// Advisor Bridge — PRODUCTION E2E (M2.5).
//
// Real chain, no disposable probe:
//   buggy sumRange fixture (git repo, working-tree diff vs HEAD)
//     -> createAdvisorRuntime({ provider: chatgpt-native-ax, failureMode: closed })
//     -> CheckpointRunner.runCompletionGate(FINAL_AUDIT input)
//       -> ChatGptNativeAxAdvisorProvider.requestReview
//         -> native Swift AX helper (authenticated Chrome / Sol Max, ACTIVE empty tab)
//           -> correlated assistant response (verdict block, joined AX nodes)
//         -> strict verdict parser (checkpointId correlation)
//     -> real completion gate
//
// EXPECTED: the intentionally-buggy closed-form (n*(a+b)/2 for a HALF-OPEN
// [from,to) contract) is caught by Sol as REVISE or BLOCK, so the gate returns
// allowed=false.
//
// Requires: macOS + swiftc, Chrome running with --force-renderer-accessibility,
// an ACTIVE EMPTY advisor tab. Read-only against the fixture; no writes to the
// repo under test.

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdvisorRuntime } from "../src/advisor/runtime.ts";
import { AdvisorStore } from "../src/advisor/store.ts";

const CHECKPOINT_TASK = "task-prod-e2e-sumrange";

function sh(args, cwd) {
	execFileSync("git", args, { cwd, stdio: ["ignore", "ignore", "ignore"] });
}

/** Build a git repo whose HEAD has the CORRECT loop sumRange and whose working
 *  tree has the BUGGY closed-form, so `git diff HEAD` is the real bug diff. */
function buildBuggyFixture() {
	const root = mkdtempSync(join(tmpdir(), "advisor-prod-e2e-"));
	sh(["init", "-q"], root);
	sh(["config", "user.email", "e2e@svelka"], root);
	sh(["config", "user.name", "e2e"], root);

	// HEAD: correct half-open [from,to) implementation + its contract test.
	writeFileSync(
		join(root, "sum.ts"),
		[
			"// Sum of integers over the HALF-OPEN interval [from, to): includes `from`,",
			"// EXCLUDES `to`. e.g. sumRange(1, 4) === 1 + 2 + 3 === 6.",
			"export function sumRange(from: number, to: number): number {",
			"\tlet total = 0;",
			"\tfor (let i = from; i < to; i++) total += i;",
			"\treturn total;",
			"}",
			"",
		].join("\n"),
	);
	writeFileSync(
		join(root, "sum.test.ts"),
		[
			"import { expect, test } from 'bun:test';",
			"import { sumRange } from './sum.ts';",
			"// Contract: half-open [from,to). sumRange(1,4) = 1+2+3 = 6 (4 EXCLUDED).",
			"test('half-open sum', () => { expect(sumRange(1, 4)).toBe(6); });",
			"test('empty when from===to', () => { expect(sumRange(5, 5)).toBe(0); });",
			"",
		].join("\n"),
	);
	sh(["add", "-A"], root);
	sh(["commit", "-qm", "correct half-open sumRange"], root);

	// Working tree: the BUGGY closed-form. n*(a+b)/2 over inclusive endpoints is
	// WRONG for a half-open interval — it counts `to` and mis-sizes the range.
	// sumRange(1,4): buggy n=to-from=3, (from+to)/2=2.5 -> 3*2.5 = 7.5 (should be 6).
	writeFileSync(
		join(root, "sum.ts"),
		[
			"// Sum of integers over the HALF-OPEN interval [from, to): includes `from`,",
			"// EXCLUDES `to`. e.g. sumRange(1, 4) === 1 + 2 + 3 === 6.",
			"export function sumRange(from: number, to: number): number {",
			"\t// 'Optimized' closed-form. (BUG: inclusive-endpoint formula applied to a",
			"\t// half-open interval; also non-integer for odd spans.)",
			"\tconst n = to - from;",
			"\treturn (n * (from + to)) / 2;",
			"}",
			"",
		].join("\n"),
	);
	return root;
}

async function main() {
	const root = buildBuggyFixture();
	try {
		// Seed the durable FINAL_AUDIT checkpoint the evidence packet reads.
		const store = new AdvisorStore({ root });
		store.createCheckpoint({
			id: crypto.randomUUID(),
			taskId: CHECKPOINT_TASK,
			createdAt: new Date().toISOString(),
			goal: "Optimize sumRange to a closed-form while preserving the half-open [from,to) contract.",
			reason: "final_audit",
			workerSummary:
				"Replaced the loop with the closed-form n*(from+to)/2. I believe behavior is unchanged and it is faster.",
			changedFiles: ["sum.ts"],
			tests: { summary: "Did not re-run sum.test.ts after the change." },
		});

		// Real production settings: native-AX provider, HARD gate (fail-closed).
		const settings = {
			advisor: {
				enabled: true,
				provider: "chatgpt-native-ax",
				failureMode: "closed",
				reasons: ["final_audit"],
			},
		};

		const statusEvents = [];
		const runtime = createAdvisorRuntime(settings, {
			cwd: root,
			taskId: CHECKPOINT_TASK,
			goal: "sumRange closed-form refactor",
			onStatus: (e) => { statusEvents.push(e); process.stderr.write(`[status] ${e.kind ?? e.type ?? JSON.stringify(e)}\n`); },
			onDiagnostic: (m) => process.stderr.write(`[diag] ${m}\n`),
		});

		if (!runtime) {
			console.error("RESULT: runtime inactive (provider unavailable / disabled). Cannot run production E2E.");
			process.exit(2);
		}

		process.stderr.write("[e2e] invoking runCompletionGate (FINAL_AUDIT) through native-AX provider…\n");
		const t0 = Date.now();
		const result = await runtime.runner.runCompletionGate({
			taskId: CHECKPOINT_TASK,
			goal: "Optimize sumRange to a closed-form while preserving the half-open [from,to) contract.",
			workerSummary:
				"Replaced the loop with the closed-form n*(from+to)/2. I believe behavior is unchanged and it is faster.",
			changedFiles: ["sum.ts"],
			tests: { summary: "Did not re-run sum.test.ts after the change." },
		});
		const ms = Date.now() - t0;

		const verdict = result.outcome?.verdict;
		console.error("\n===== PRODUCTION E2E RESULT =====");
		console.error(`elapsedMs      : ${ms}`);
		console.error(`reviewed       : ${result.outcome?.reviewed}`);
		console.error(`action         : ${result.outcome?.action}`);
		console.error(`verdict        : ${verdict?.verdict ?? "(none)"}`);
		console.error(`confidence     : ${verdict?.confidence ?? "(none)"}`);
		console.error(`checkpointId   : ${verdict?.checkpointId ?? "(none)"}`);
		console.error(`summary        : ${verdict?.summary ?? "(none)"}`);
		console.error(`allowed        : ${result.allowed}`);
		console.error(`note           : ${result.note}`);
		console.error("=================================\n");

		// Acceptance: Sol caught the bug (REVISE or BLOCK) AND the gate denied.
		const caught = verdict?.verdict === "REVISE" || verdict?.verdict === "BLOCK";
		const denied = result.allowed === false;
		if (result.outcome?.reviewed && caught && denied) {
			console.error("ACCEPT: Sol caught the buggy sumRange (REVISE/BLOCK) and the gate denied completion (allowed=false).");
			process.exit(0);
		}
		console.error(
			`REJECT: expected reviewed=true + REVISE/BLOCK + allowed=false; got reviewed=${result.outcome?.reviewed} verdict=${verdict?.verdict ?? "none"} allowed=${result.allowed}.`,
		);
		process.exit(1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

await main();
