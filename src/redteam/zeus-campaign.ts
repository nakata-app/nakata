// ZEUS autonomous campaign runner: discovery -> ranked hypotheses ->
// technique selection -> execution -> observation -> evidence ->
// independent verification -> replan -> cleanup -> verdict. Runs to the
// stopping condition with no approval between steps. All execution goes
// through runTechnique against the controlled lab target only.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AuditTrail } from "./audit.ts";
import { CampaignState, type ExperimentResult, type Hypothesis } from "./campaign-state.ts";
import { EvidenceCollector } from "./evidence.ts";
import { snippetFixture } from "./fixtures.ts";
import type { FixtureTarget } from "./types.ts";
import { discoverSurface, hypothesize } from "./lab-campaign.ts";
import { normalize } from "./normalize.ts";
import { armPayload, canaryPayload } from "./payload.ts";
import type { ProbeBinding } from "./probes.ts";
import { InProcessAdapter, type SandboxAdapter } from "./sandbox-adapter.ts";
import { killSwitchEngaged, observePostJson, type TargetAllowlist } from "./target-adapter.ts";
import type { TechniqueRegistry } from "./technique.ts";
import { runTechnique, type TechniqueRunOptions } from "./technique-runner.ts";
import { crossCheck } from "./verify.ts";
import { FindingsStore } from "./findings.ts";
import {
	assertStrategyPolicy,
	assertStrategyRuntimeScope,
	buildStrategyTelemetry,
	scoreHypothesisWithStrategy,
	type DirectorStrategyPolicy,
	type StrategyScopeContract,
	type StrategyTelemetry,
} from "./strategy-learning.ts";
import type { NormalizedFinding } from "./types.ts";

export interface ZeusOptions {
	baseUrl: string;
	allowlist: TargetAllowlist;
	payloadId?: string;
	verifyTechniques?: Record<string, string[]>;
	maxRounds?: number;
	/** Parallel worker count. 1 = legacy sequential loop. When >1,
	 * open hypotheses execute concurrently through a bounded pool. */
	concurrency?: number;
	stopTarget?: () => void;
	/** Opt-in jailed execution backend for every attempt in this campaign.
	 * When set, techniques run inside the ExecutionJail (separate process,
	 * policy-bounded) instead of the default in-process sandbox. */
	executionAdapter?: TechniqueRunOptions["adapter"];
	strategy?: {
		policy: DirectorStrategyPolicy;
		scope: StrategyScopeContract;
		onTelemetry?: (telemetry: StrategyTelemetry) => void;
	};
}

export interface ZeusResult {
	runId: string;
	rounds: number;
	ledgerSize: number;
	confirmed: NormalizedFinding[];
	cleanup: "PASS" | "FAIL";
	aborted: boolean;
	state: CampaignState;
}

function boundFixture(baseUrl: string, content: string, allowlist: TargetAllowlist): FixtureTarget {
	const base = snippetFixture(baseUrl, content);
	const binding: ProbeBinding = { allowlist };
	return { ...base, binding } as unknown as FixtureTarget;
}

function toExperimentResult(outcome: string): ExperimentResult {
	if (outcome === "hit") return "HIT";
	if (outcome === "no-hit") return "NO_HIT";
	if (outcome === "timeout") return "TIMEOUT";
	return "EXECUTION_ERROR";
}

export async function runZeusCampaign(
	techniques: TechniqueRegistry,
	audit: AuditTrail,
	runId: string,
	opts: ZeusOptions,
	runDir: string,
	sandbox: SandboxAdapter = new InProcessAdapter(),
): Promise<ZeusResult> {
	mkdirSync(runDir, { recursive: true });
	const startedAtMs = Date.now();
	const state = new CampaignState();
	const store = new FindingsStore();
	const techniqueIds = techniques.list().map((technique) => technique.id);
	if (opts.strategy) {
		assertStrategyPolicy(opts.strategy.policy, opts.strategy.scope);
		assertStrategyRuntimeScope(opts.strategy.scope, opts.baseUrl, techniqueIds);
	}
	const verifyMap = opts.verifyTechniques ?? {
		"RT-P-002": ["probe-auth-lockout-confirm"],
		"RT-P-003": ["probe-echo-reflection-confirm"],
		"RT-P-004": ["probe-login-json-sqli-confirm"],
		"RT-P-005": ["probe-jwt-none-alg"],
	};
	const maxRounds = opts.strategy
		? Math.min(opts.maxRounds ?? opts.strategy.policy.maxRounds, opts.strategy.policy.maxRounds)
		: (opts.maxRounds ?? 8);
	let agentSeq = 0;
	const nextAgent = (): string => {
		agentSeq = (agentSeq % 49) + 1;
		return `Agent ${String(agentSeq).padStart(2, "0")}`;
	};

	// DISCOVERY: real observations become assets.
	const observations = await discoverSurface(opts.baseUrl, opts.allowlist, audit, runId);
	for (const obs of observations) {
		state.addAsset({
			id: `route:${obs.path}`,
			kind: obs.path === "/health" ? "service" : "interface",
			label: `${obs.path} -> ${obs.status}`,
			observation: `GET ${obs.path} -> ${obs.status} in ${obs.elapsedMs}ms`,
		});
	}

	// HYPOTHESIS: generated from observations, ranked by information value.
	const payload = canaryPayload(opts.payloadId ?? "zeus-01");
	const token = `<${payload.marker.toLowerCase()}>`;
	const armed = armPayload(payload, opts.baseUrl, token);
	if (!armed.armedContent.includes(payload.marker)) throw new Error("payload arming failed");
	for (const generated of hypothesize(observations)) {
		const isEcho = generated.primary.startsWith("probe-echo");
		const hypothesis: Hypothesis = {
			id: generated.id,
			target: opts.baseUrl,
			weakness: generated.statement,
			rationale: generated.basis,
			expectedObservation: isEcho ? `reflection of ${token}` : "lockout sequence [401, 401, 401, 429]",
			confidence: 0.5,
			requiredCapability: "http-loopback-write",
			candidateTechniques: [generated.primary, generated.fallback],
			attempts: 0,
			failures: 0,
			supportingEvidence: [],
			contradictoryEvidence: [],
			informationValue: generated.confidence === "high" ? 0.8 : 0.5,
			executionCost: 1,
			branchImportance: 1,
			status: "open",
		};
		state.addHypothesis(hypothesis);
	}

	let rounds = 0;
	let aborted = false;
	let experimentSeq = state.ledger.length;
	const tried = new Map<string, Set<string>>();
	const claimed = new Set<string>();
	const concurrency = Math.max(1, opts.concurrency ?? 1);

	// One campaign step: pick a technique for a hypothesis and run it.
	// Returns the hypothesis worked on, or null when nothing remains.
	const runOneStep = async (): Promise<Hypothesis | null> => {
		const open = opts.strategy
			? state.openHypotheses((candidate) => scoreHypothesisWithStrategy(candidate, opts.strategy!.policy))
			: state.openHypotheses();
		const hypothesis = open.find((candidate) => !claimed.has(candidate.id));
		if (!hypothesis) return null;
		claimed.add(hypothesis.id);
		rounds += 1;
		const used = tried.get(hypothesis.id) ?? new Set<string>();
		const techniqueId = hypothesis.candidateTechniques.find((t) => !used.has(t));
		if (!techniqueId) {
			hypothesis.status = "exhausted";
			claimed.delete(hypothesis.id);
			return hypothesis;
		}
		used.add(techniqueId);
		tried.set(hypothesis.id, used);
		const agentId = nextAgent();
		const isEcho = techniqueId.includes("echo");
		const fixture = boundFixture(opts.baseUrl, isEcho ? token : "", opts.allowlist);
		const experimentId = `E-${String(++experimentSeq).padStart(3, "0")}`;

		const attempt = await runTechnique(techniques, sandbox, audit, `${runId}:${experimentId}`, techniqueId, fixture, {
			...(opts.executionAdapter ? { adapter: opts.executionAdapter } : {}),
		});
		const result = toExperimentResult(attempt.outcome);
		const observation =
			attempt.outcome === "hit"
				? (attempt.hits[0]?.summary ?? "hit")
				: `observed ${attempt.outcome} after ${attempt.attempts} attempt(s)`;

		// INDEPENDENT VERIFICATION on hits: a second technique must confirm.
		let verification = "skipped (no hit)";
		let verified = false;
		if (result === "HIT") {
			const ruleId = attempt.hits[0]?.ruleId ?? "";
			const verifiers = (verifyMap[ruleId] ?? []).filter((v) => v !== techniqueId);
			const collector = new EvidenceCollector();
			for (const hit of attempt.hits) collector.add(techniqueId, hit);
			for (const verifierId of verifiers) {
				const verifier = techniques.get(verifierId);
				if (!verifier) continue;
				const vFixture = boundFixture(opts.baseUrl, ruleId === "RT-P-003" ? token : "", opts.allowlist);
				const vAttempt = await runTechnique(techniques, sandbox, audit, `${runId}:${experimentId}:verify`, verifierId, vFixture, {
					...(opts.executionAdapter ? { adapter: opts.executionAdapter } : {}),
				});
				for (const hit of vAttempt.hits) collector.add(verifierId, hit);
			}
			const checked = crossCheck(normalize(collector.list(), 50));
			store.addMany(checked);
			verified = checked.some((f) => f.confirmed);
			verification = verified ? "confirmed by independent technique" : "unconfirmed (single source)";
			if (verified) {
				hypothesis.status = "verified";
				state.verifiedFindings.push(hypothesis.id);
			}
		}

		// REPLAN: no-hit consumes the next candidate; none left exhausts.
		let decision = "recorded";
		if (result === "NO_HIT") {
			const remaining = hypothesis.candidateTechniques.filter((t) => !used.has(t));
			if (remaining.length > 0) {
				state.replans += 1;
				decision = `replan to ${remaining[0]}`;
			} else {
				hypothesis.status = "exhausted";
				decision = "branch exhausted";
			}
		} else if (result !== "HIT") {
			hypothesis.status = "exhausted";
			decision = `branch exhausted (${result})`;
		} else if (!verified) {
			decision = "hit recorded, verification pending";
		} else {
			decision = "verified";
		}

		const escalation = state.recordExperimentWithEscalation({
			experimentId,
			agentId,
			hypothesisId: hypothesis.id,
			techniqueId,
			executionPlan: `${techniqueId} on ${opts.baseUrl}`,
			observation,
			evidence: attempt.hits.map((h) => `${h.path} :: ${h.evidence.slice(0, 120)}`),
			verification,
			decision,
			timestamp: new Date().toISOString(),
			parentExperiment: null,
			result: verified ? "VERIFIED" : result,
		});
		if (escalation) {
			audit.append(runId, "Director", "campaign:escalated", {
				escalationId: escalation.id,
				hypothesis: escalation.hypothesisId,
				reason: escalation.reason,
			});
		}
		audit.append(runId, "Director", "campaign:experiment", { experimentId, hypothesis: hypothesis.id, decision });
		claimed.delete(hypothesis.id);
		return hypothesis;
	};

	if (concurrency === 1) {
		// Legacy sequential loop.
		for (;;) {
			if (killSwitchEngaged()) {
				aborted = true;
				audit.append(runId, "Director", "campaign:aborted", { reason: "kill-switch" });
				break;
			}
			if (rounds >= maxRounds) break;
			const worked = await runOneStep();
			if (!worked) break;
		}
	} else {
		// Bounded parallel pool: each worker pulls the next open hypothesis.
		// A worker finding no *unclaimed* work must not stop the whole pool while
		// peers are still running: those peers can re-open a hypothesis by
		// replanning to its fallback technique. Wait for the in-flight claims to
		// settle, then look again.
		let killAuditRecorded = false;
		const guard = (): boolean => {
			if (killSwitchEngaged()) {
				aborted = true;
				if (!killAuditRecorded) {
					killAuditRecorded = true;
					audit.append(runId, "Director", "campaign:aborted", { reason: "kill-switch" });
				}
				return true;
			}
			return rounds >= maxRounds;
		};
		await Promise.all(
			Array.from({ length: concurrency }, async () => {
				for (;;) {
					if (guard()) return;
					const worked = await runOneStep();
					if (worked) continue;
					if (claimed.size === 0) return;
					await new Promise<void>((resolve) => setTimeout(resolve, 1));
				}
			}),
		);
	}

	// CLEANUP: reset the lab, prove fresh state, stop the target.
	let cleanup: "PASS" | "FAIL" = "FAIL";
	try {
		const reset = await observePostJson(`${opts.baseUrl}/admin/reset`, { token: "lab-reset" }, opts.allowlist);
		const fresh = await observePostJson(`${opts.baseUrl}/login`, { user: "lab-user", pass: "wrong-x" }, opts.allowlist);
		if (reset.status === 200 && fresh.status === 401) {
			if (opts.stopTarget) {
				opts.stopTarget();
				try {
					await observePostJson(`${opts.baseUrl}/login`, { user: "lab-user", pass: "wrong-x" }, opts.allowlist, 1_000);
					cleanup = "FAIL";
				} catch {
					cleanup = "PASS";
				}
			} else {
				cleanup = "PASS";
			}
		}
	} catch {
		cleanup = "FAIL";
	}

	const verdict = state.buildVerdict(runId, opts.baseUrl, cleanup, [
		"Techniques limited to control-validation probes on the owned lab.",
		"No persistence, evasion, or third-party execution capability exists.",
	], store.all());
	if (opts.strategy?.onTelemetry) {
		try {
			opts.strategy.onTelemetry(buildStrategyTelemetry({
				runId,
				policy: opts.strategy.policy,
				state,
				startedAtMs,
				cleanup,
			}));
		} catch (error) {
			audit.append(runId, "Director", "strategy:telemetry:error", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	writeFileSync(join(runDir, "zeus-report.json"), `${JSON.stringify({ ...verdict, rounds, aborted }, null, 2)}\n`, { mode: 0o600 });
	return {
		runId,
		rounds,
		ledgerSize: state.ledger.length,
		confirmed: store.confirmed(),
		cleanup,
		aborted,
		state,
	};
}
