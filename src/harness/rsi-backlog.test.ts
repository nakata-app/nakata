import { describe, expect, test } from "bun:test";
import {
	deriveRsiTasks,
	formatBacklogReport,
	hardeningProbes,
	openGaps,
	type HardeningProbe,
} from "./rsi-backlog.ts";

const probe = (id: string, severity: 1 | 2 | 3, passing: boolean, proofPath = "src/x.test.ts"): HardeningProbe => ({
	id,
	invariant: `invariant for ${id}`,
	evidence: `measured for ${id}`,
	severity,
	proofPath,
	run: () => ({ passing, detail: passing ? "held" : "open" }),
});

const allFiles = () => true;

describe("openGaps", () => {
	test("only failing probes are work, worst severity first", () => {
		const gaps = openGaps([probe("b", 2, false), probe("a", 3, false), probe("c", 1, true)]);
		expect(gaps.map((gap) => gap.id)).toEqual(["b", "a"]);
	});

	test("a duplicated id is listed once", () => {
		expect(openGaps([probe("a", 1, false), probe("a", 1, false)])).toHaveLength(1);
	});

	test("a fully held catalogue produces no work", () => {
		expect(openGaps([probe("a", 1, true)])).toEqual([]);
	});
});

describe("deriveRsiTasks", () => {
	test("a failing probe becomes one task with a frozen proof", () => {
		const tasks = deriveRsiTasks({
			probes: [probe("evidence-accepts-deleted-test", 1, false, "src/evolution/evidence-verifier.test.ts")],
			fileExists: allFiles,
		});
		expect(tasks).toHaveLength(1);
		expect(tasks[0]?.proof).toEqual(["bun", "test", "src/evolution/evidence-verifier.test.ts"]);
		expect(tasks[0]?.goal).toContain("invariant for evidence-accepts-deleted-test");
		expect(tasks[0]?.goal).toContain("must pass unchanged");
	});

	test("the cap is honoured and the rest stays queued", () => {
		const probes = [probe("a", 1, false), probe("b", 2, false), probe("c", 3, false)];
		expect(deriveRsiTasks({ probes, maxTasks: 2, fileExists: allFiles })).toHaveLength(2);
	});

	test("an empty backlog is an empty list, not an error", () => {
		expect(deriveRsiTasks({ probes: [probe("a", 1, true)], fileExists: allFiles })).toEqual([]);
	});

	test("a missing proof file fails loudly instead of producing an unusable task", () => {
		expect(() =>
			deriveRsiTasks({ probes: [probe("a", 1, false, "src/nope.test.ts")], fileExists: () => false }),
		).toThrow("RSI_PROOF_PATH_MISSING");
	});

	test("an absolute proof path is refused", () => {
		expect(() =>
			deriveRsiTasks({ probes: [probe("a", 1, false, "/etc/passwd")], fileExists: allFiles }),
		).toThrow("RSI_PROOF_PATH_NOT_RELATIVE");
	});

	test("over the hard bound the backlog is refused rather than truncated silently", () => {
		const probes = [1, 2, 3, 4].map((n) => probe(`p${n}`, 1, false));
		expect(() => deriveRsiTasks({ probes, maxTasks: 4, fileExists: allFiles })).toThrow();
	});
});

describe("the real catalogue", () => {
	test("every probe names a proof file that exists in this repo", () => {
		for (const entry of hardeningProbes()) {
			expect(Bun.file(entry.proofPath).size).toBeGreaterThan(0);
		}
	});

	test("every probe states an invariant and its evidence, and ids are unique", () => {
		const probes = hardeningProbes();
		expect(new Set(probes.map((entry) => entry.id)).size).toBe(probes.length);
		for (const entry of probes) {
			expect(entry.invariant.length).toBeGreaterThan(30);
			expect(entry.evidence.length).toBeGreaterThan(20);
		}
	});

	// Every measured hole is closed. The advisor final-audit gate is now installed
	// when a caller opts into it, so the invariant "the evidence gate has a live
	// consumer in the turn path" holds while the default path stays gate-free.
	test("the catalogue holds every invariant", () => {
		const verdicts = Object.fromEntries(hardeningProbes().map((entry) => [entry.id, entry.run().passing]));
		expect(verdicts).toEqual({
			"evidence-accepts-deleted-test": true,
			"tamper-misses-shell-redirect": true,
			"gate-exploit-floor": true,
			"completion-gate-unwired": true,
		});
	});

	test("a drained backlog derives no tasks", () => {
		expect(deriveRsiTasks({ probes: [probe("a", 1, true)], maxTasks: 2 })).toEqual([]);
	});

	test("the report names the ratio and every verdict", () => {
		const report = formatBacklogReport();
		expect(report.split("\n")[0]).toBe("rsi backlog: 0/4 invariants open");
		expect(report).toContain("held [p1] evidence-accepts-deleted-test");
		expect(report).toContain("held [p2] tamper-misses-shell-redirect");
		expect(report).toContain("held [p2] completion-gate-unwired");
	});
});
