import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	formatCorpusReport,
	metricsFromVerdict,
	reportCorpus,
	type RunVerdictShape,
} from "./campaign-report.ts";

function writeVerdict(dir: string, runId: string, verdict: RunVerdictShape): string {
	const runDir = join(dir, runId);
	mkdirSync(runDir, { recursive: true });
	writeFileSync(join(runDir, "verdict.json"), JSON.stringify(verdict));
	return runDir;
}

const baseVerdict: RunVerdictShape = {
	runId: "r1",
	techniqueSelected: ["t1", "t2"],
	payloadGenerated: { id: "p1" },
	targetActions: [{}, {}],
	observedSecurityOutcome: ["o1"],
	evidence: ["e1", "e2", "e3"],
	independentVerification: "PASS",
	replan: "NONE",
	cleanup: "PASS",
	findings: [{ id: "f1" }, { id: "f2" }, { id: "f3" }, { id: "f4" }],
	confirmed: [{ id: "f1" }, { id: "f2" }],
	steps: [{}, {}],
	discovery: [{}, {}, {}],
	generatedHypotheses: [{}, {}, {}, {}],
	aborted: false,
};

describe("metricsFromVerdict", () => {
	test("derives counts and confirm rate from a full verdict", () => {
		const m = metricsFromVerdict("r1", baseVerdict);
		expect(m.techniques).toBe(2);
		expect(m.evidence).toBe(3);
		expect(m.findings).toBe(4);
		expect(m.confirmed).toBe(2);
		expect(m.confirmRate).toBe(0.5);
		expect(m.cleanup).toBe("PASS");
		expect(m.aborted).toBe(false);
	});

	test("missing arrays default to zero and rate to 0, not NaN", () => {
		const m = metricsFromVerdict("r2", { runId: "r2" });
		expect(m.findings).toBe(0);
		expect(m.confirmRate).toBe(0);
		expect(m.cleanup).toBe("UNKNOWN");
	});
});

describe("reportCorpus", () => {
	test("aggregates runs and skips verdict-less or corrupt directories", () => {
		const dir = mkdtempSync(join(tmpdir(), "report-"));
		try {
			writeVerdict(dir, "a-run", baseVerdict);
			writeVerdict(dir, "b-run", { ...baseVerdict, runId: "b-run", confirmed: [], findings: [] });
			// directory with no verdict: excluded
			mkdirSync(join(dir, "no-verdict"));
			// corrupt verdict: excluded
			const corruptDir = join(dir, "corrupt");
			mkdirSync(corruptDir);
			writeFileSync(join(corruptDir, "verdict.json"), "{not json");

			const report = reportCorpus(dir);
			expect(report.runs).toBe(2);
			expect(report.aborted).toBe(0);
			expect(report.cleanupsPassed).toBe(2);
			expect(report.totalFindings).toBe(4);
			expect(report.totalConfirmed).toBe(2);
			expect(report.confirmedRuns).toBe(1);
			expect(report.perRun.map((r) => r.runId).sort()).toEqual(["b-run", "r1"]); // runId from verdict content, dir name is only a fallback
			expect(report.avgConfirmRate).toBe(0.5); // only a-run has findings
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("counts aborted runs and failed cleanups honestly", () => {
		const dir = mkdtempSync(join(tmpdir(), "report2-"));
		try {
			writeVerdict(dir, "dead", { ...baseVerdict, aborted: true, cleanup: "FAIL" });
			const report = reportCorpus(dir);
			expect(report.runs).toBe(1);
			expect(report.aborted).toBe(1);
			expect(report.cleanupsPassed).toBe(0);
			const text = formatCorpusReport(report);
			expect(text).toContain("aborted=1");
			expect(text).toContain("cleanup=FAIL");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
