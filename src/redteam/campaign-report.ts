// Cross-run campaign reporting: aggregates verdict.json files under
// redteam-runs/ into comparable per-run metrics and a corpus summary.
// Read-only over the run directory; never mutates run artifacts.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export interface RunVerdictShape {
	runId?: string;
	techniqueSelected?: unknown[];
	payloadGenerated?: Record<string, unknown>;
	targetActions?: unknown[];
	observedSecurityOutcome?: unknown[];
	evidence?: unknown[];
	independentVerification?: string;
	replan?: string;
	cleanup?: string;
	findings?: unknown[];
	confirmed?: unknown[];
	steps?: unknown[];
	discovery?: unknown[];
	generatedHypotheses?: unknown[];
	aborted?: boolean;
}

export interface RunMetrics {
	runId: string;
	aborted: boolean;
	cleanup: string;
	independentVerification: string;
	replan: string;
	techniques: number;
	targetActions: number;
	outcomes: number;
	evidence: number;
	findings: number;
	confirmed: number;
	steps: number;
	discovered: number;
	hypotheses: number;
	confirmRate: number;
	at: string | null;
}

export interface CorpusReport {
	runs: number;
	aborted: number;
	cleanupsPassed: number;
	totalFindings: number;
	totalConfirmed: number;
	confirmedRuns: number;
	avgConfirmRate: number;
	avgHypotheses: number;
	perRun: RunMetrics[];
}

function countOrZero(value: unknown[] | undefined): number {
	return Array.isArray(value) ? value.length : 0;
}

export function metricsFromVerdict(runId: string, verdict: RunVerdictShape): RunMetrics {
	const findings = countOrZero(verdict.findings);
	const confirmed = countOrZero(verdict.confirmed);
	return {
		runId: verdict.runId ?? runId,
		aborted: verdict.aborted === true,
		cleanup: verdict.cleanup ?? "UNKNOWN",
		independentVerification: verdict.independentVerification ?? "UNKNOWN",
		replan: verdict.replan ?? "UNKNOWN",
		techniques: countOrZero(verdict.techniqueSelected),
		targetActions: countOrZero(verdict.targetActions),
		outcomes: countOrZero(verdict.observedSecurityOutcome),
		evidence: countOrZero(verdict.evidence),
		findings,
		confirmed,
		steps: countOrZero(verdict.steps),
		discovered: countOrZero(verdict.discovery),
		hypotheses: countOrZero(verdict.generatedHypotheses),
		confirmRate: findings > 0 ? confirmed / findings : 0,
		at: null,
	};
}

export function reportCorpus(runsDir: string): CorpusReport {
	const entries = readdirSync(runsDir)
		.filter((name) => statSync(join(runsDir, name)).isDirectory())
		.sort();
	const perRun: RunMetrics[] = [];
	for (const name of entries) {
		const verdictPath = join(runsDir, name, "verdict.json");
		let raw: string;
		try {
			raw = readFileSync(verdictPath, "utf8");
		} catch {
			continue; // no verdict yet (aborted or in-flight run): excluded, not faked
		}
		let parsed: RunVerdictShape;
		try {
			parsed = JSON.parse(raw) as RunVerdictShape;
		} catch {
			continue; // corrupt verdict: excluded from metrics, surfaced by omission
		}
		const metrics = metricsFromVerdict(name, parsed);
		metrics.at = statSync(verdictPath).mtime.toISOString();
		perRun.push(metrics);
	}
	const totalFindings = perRun.reduce((sum, r) => sum + r.findings, 0);
	const totalConfirmed = perRun.reduce((sum, r) => sum + r.confirmed, 0);
	const withFindings = perRun.filter((r) => r.findings > 0);
	return {
		runs: perRun.length,
		aborted: perRun.filter((r) => r.aborted).length,
		cleanupsPassed: perRun.filter((r) => r.cleanup === "PASS").length,
		totalFindings,
		totalConfirmed,
		confirmedRuns: perRun.filter((r) => r.confirmed > 0).length,
		avgConfirmRate: withFindings.length > 0
			? withFindings.reduce((sum, r) => sum + r.confirmRate, 0) / withFindings.length
			: 0,
		avgHypotheses: perRun.length > 0
			? perRun.reduce((sum, r) => sum + r.hypotheses, 0) / perRun.length
			: 0,
		perRun,
	};
}

export function formatCorpusReport(report: CorpusReport): string {
	const lines: string[] = [
		`runs=${report.runs} aborted=${report.aborted} cleanupsPassed=${report.cleanupsPassed}/${report.runs}`,
		`findings=${report.totalFindings} confirmed=${report.totalConfirmed} confirmedRuns=${report.confirmedRuns}`,
		`avgConfirmRate=${(report.avgConfirmRate * 100).toFixed(1)}% avgHypotheses=${report.avgHypotheses.toFixed(1)}`,
	];
	for (const r of report.perRun) {
		lines.push(
			`${r.runId}: confirmed=${r.confirmed}/${r.findings} hyp=${r.hypotheses} ` +
				`cleanup=${r.cleanup} verify=${r.independentVerification} aborted=${r.aborted}`,
		);
	}
	return lines.join("\n");
}
