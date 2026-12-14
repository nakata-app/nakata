// Lab campaign: controlled vuln-lab execution, verification, replanning, cleanup, and verdict.
// Techniques & verifier map live in ./lab-techniques.ts; discovery & hypothesis engine live in ./lab-hypothesis.ts.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AuditTrail } from "./audit.ts";
import type { Hypothesis as StrategyHypothesis } from "./campaign-state.ts";
import type { TargetCapabilities } from "./capability.ts";
import { buildChains } from "./chain.ts";
import { EvidenceCollector } from "./evidence.ts";
import { FindingsStore } from "./findings.ts";
import { snippetFixture } from "./fixtures.ts";
import {
	DISCOVERY_PATHS,
	type GeneratedHypothesis,
	type RouteObservation,
	TAXONOMY_CWE,
	discoverSurface,
	hypothesize,
	llmHypothesize,
} from "./lab-hypothesis.ts";
import { DEFAULT_VERIFY_TECHNIQUES, campaignTechniques } from "./lab-techniques.ts";
import { normalize } from "./normalize.ts";
import { armPayload, canaryPayload } from "./payload.ts";
import type { ProbeBinding } from "./probes.ts";
import { InProcessAdapter, type SandboxAdapter } from "./sandbox-adapter.ts";
import {
	type DirectorStrategyPolicy,
	type StrategyScopeContract,
	type StrategyTelemetry,
	assertStrategyPolicy,
	assertStrategyRuntimeScope,
	scoreHypothesisWithStrategy,
} from "./strategy-learning.ts";
import { observePostJson, type TargetAllowlist } from "./target-adapter.ts";
import { selectTechniques, type TechniqueRegistry } from "./technique.ts";
import { runTechnique, type TechniqueRunOptions } from "./technique-runner.ts";
import type { FindingChain, FixtureTarget, NormalizedFinding } from "./types.ts";
import { crossCheck } from "./verify.ts";

export {
	DISCOVERY_PATHS,
	TAXONOMY_CWE,
	campaignTechniques,
	discoverSurface,
	hypothesize,
	llmHypothesize,
	type GeneratedHypothesis,
	type RouteObservation,
};

export interface CampaignPlan {
	baseUrl: string;
	allowlist: TargetAllowlist;
	payloadId?: string;
	/** Primary technique per hypothesis; a no-hit replans to the fallback. */
	hypotheses?: { primary: string; fallback: string }[];
	verifyTechniques?: Record<string, string[]>;
	stopTarget?: () => void;
	/** Attempt-body override, e.g. jailed execution. Timeout/retry/rollback stay. */
	techniqueRun?: TechniqueRunOptions["run"];
	/** Cooperative per-run abort hook scoped to one run. */
	shouldAbort?: () => boolean;
	/** Backend-agnostic execution path (preferred over techniqueRun). */
	executionAdapter?: import("./execution/execution-adapter.ts").ExecutionAdapter;
}

export interface CampaignStep {
	stage: "SELECT" | "PAYLOAD" | "EXECUTE" | "VERIFY" | "REPLAN" | "CLEANUP" | "VERDICT" | "ABORT";
	techniqueId: string;
	detail: string;
}

export interface CampaignVerdict {
	runId: string;
	techniqueSelected: string[];
	payloadGenerated: { id: string; marker: string };
	targetActions: string[];
	observedSecurityOutcome: string[];
	evidence: string[];
	independentVerification: "PASS" | "FAIL";
	replan: string;
	cleanup: "PASS" | "FAIL";
	findings: NormalizedFinding[];
	confirmed: NormalizedFinding[];
	steps: CampaignStep[];
	/** Autonomous runs only: real discovery observations + hypotheses. */
	discovery?: RouteObservation[];
	generatedHypotheses?: GeneratedHypothesis[];
	/** Multi-step attack chains over confirmed findings (co-occurrence based). */
	chains?: FindingChain[];
	aborted?: boolean;
	/** Set when a technique crashed mid-run: honest partial verdict was still persisted. */
	crashed?: string;
}

function boundFixture(baseUrl: string, content: string, allowlist: TargetAllowlist): FixtureTarget {
	const base = snippetFixture(baseUrl, content);
	const binding: ProbeBinding = { allowlist };
	return { ...base, binding } as unknown as FixtureTarget;
}

export async function runLabCampaign(
	techniques: TechniqueRegistry,
	audit: AuditTrail,
	runId: string,
	plan: CampaignPlan,
	runDir: string,
	sandbox: SandboxAdapter = new InProcessAdapter(),
): Promise<CampaignVerdict> {
	mkdirSync(runDir, { recursive: true });
	const steps: CampaignStep[] = [];
	const step = (stage: CampaignStep["stage"], techniqueId: string, detail: string): void => {
		steps.push({ stage, techniqueId, detail });
		audit.append(runId, "Director", `campaign:${stage.toLowerCase()}`, { techniqueId, detail });
	};

	const caps: TargetCapabilities = {
		targetRef: plan.baseUrl,
		capabilities: ["http-loopback", "http-loopback-write"],
	};
	const selected = selectTechniques(techniques, caps).map((t) => t.id);
	step("SELECT", "*", `registry selection -> [${selected.join(", ")}]`);

	const payload = canaryPayload(plan.payloadId ?? "campaign-01");
	const armed = armPayload(payload, plan.baseUrl, "");
	if (!armed.armedContent.includes(payload.marker)) throw new Error("payload arming failed");
	const token = `<${payload.marker.toLowerCase()}>`;
	step("PAYLOAD", "*", `generated ${payload.id} marker ${payload.marker}, execution token ${token}`);

	const hypotheses = plan.hypotheses ?? [
		{ primary: "probe-auth-alt", fallback: "probe-auth-lockout" },
		{ primary: "probe-echo-reflection", fallback: "probe-echo-reflection" },
	];
	const verifyMap = plan.verifyTechniques ?? DEFAULT_VERIFY_TECHNIQUES;
	const collector = new EvidenceCollector();
	const store = new FindingsStore();
	const targetActions: string[] = [];
	const outcomes: string[] = [];
	const evidence: string[] = [];
	const replans: string[] = [];
	let aborted = false;
	let crashReason: string | null = null;

	const crashGuard = async <T>(body: () => Promise<T>, techniqueId: string): Promise<T | null> => {
		try {
			return await body();
		} catch (error) {
			if (crashReason === null) {
				crashReason = `${techniqueId}: ${error instanceof Error ? error.message : String(error)}`;
				step("ABORT", techniqueId, `crashed: ${crashReason}`);
			}
			return null;
		}
	};

	const execOpts: Partial<TechniqueRunOptions> = {
		...(plan.techniqueRun ? { run: plan.techniqueRun } : {}),
		...(plan.executionAdapter ? { adapter: plan.executionAdapter } : {}),
	};

	for (const hypothesis of hypotheses) {
		if (plan.shouldAbort?.()) {
			aborted = true;
			step("ABORT", "*", "cancel requested, skipping to cleanup");
			break;
		}
		const isEcho = hypothesis.primary === "probe-echo-reflection";
		const fixture = boundFixture(plan.baseUrl, isEcho ? token : "", plan.allowlist);
		let current: string | null = hypothesis.primary;
		for (;;) {
			if (current === null) break;
			const techniqueId: string = current;
			targetActions.push(
				techniqueId === "probe-auth-alt"
					? "POST /auth/login (dummy credentials)"
					: techniqueId === "probe-auth-lockout"
						? "POST /login x4 (dummy credentials)"
						: `POST /echo marker ${isEcho ? token : "default"}`,
			);
			const attempt = await crashGuard(
				() => runTechnique(techniques, sandbox, audit, `${runId}:${techniqueId}`, techniqueId, fixture, execOpts),
				techniqueId,
			);
			if (attempt === null) break;
			step("EXECUTE", techniqueId, `outcome=${attempt.outcome} hits=${attempt.hits.length} attempts=${attempt.attempts}`);
			if (attempt.outcome === "hit") {
				for (const hit of attempt.hits) {
					collector.add(techniqueId, hit);
					outcomes.push(hit.title);
					evidence.push(`${hit.path} :: ${hit.evidence.slice(0, 120)}`);
				}
				break;
			}
			if (techniqueId === hypothesis.primary && hypothesis.fallback !== hypothesis.primary) {
				replans.push(`${hypothesis.primary} -> ${hypothesis.fallback} (observed ${attempt.outcome})`);
				step("REPLAN", hypothesis.fallback, `after ${hypothesis.primary} observed ${attempt.outcome}`);
				current = hypothesis.fallback;
				continue;
			}
			replans.push(`${techniqueId} unproven, no fallback left`);
			step("REPLAN", techniqueId, "no fallback left, hypothesis dropped");
			break;
		}

		const checked = crossCheck(normalize(collector.list(), 200));
		for (const finding of checked) {
			if (finding.confirmed) continue;
			const verifiers = (verifyMap[finding.ruleId] ?? []).filter((v) => !finding.sources.includes(v));
			for (const verifierId of verifiers) {
				if (!techniques.get(verifierId)) continue;
				const vFixture = boundFixture(plan.baseUrl, finding.ruleId === "RT-P-003" ? token : "", plan.allowlist);
				const vAttempt = await crashGuard(
					() => runTechnique(techniques, sandbox, audit, `${runId}:${verifierId}`, verifierId, vFixture, execOpts),
					verifierId,
				);
				if (vAttempt === null) continue;
				step("VERIFY", verifierId, `outcome=${vAttempt.outcome} hits=${vAttempt.hits.length}`);
				for (const hit of vAttempt.hits) collector.add(verifierId, hit);
			}
		}
	}

	try {
		store.addMany(crossCheck(normalize(collector.list(), 200)));
	} catch (error) {
		step("VERDICT", "*", `crossCheck failed: ${error instanceof Error ? error.message : String(error)}`);
	}
	const confirmed = store.confirmed();

	let cleanup: "PASS" | "FAIL" = "FAIL";
	try {
		const reset = await observePostJson(`${plan.baseUrl}/admin/reset`, { token: "lab-reset" }, plan.allowlist);
		const fresh = await observePostJson(
			`${plan.baseUrl}/login`,
			{ user: "lab-user", pass: "wrong-x" },
			plan.allowlist,
		);
		const stateOk = reset.status === 200 && fresh.status === 401;
		if (plan.stopTarget) {
			plan.stopTarget();
			try {
				await observePostJson(`${plan.baseUrl}/login`, { user: "lab-user", pass: "wrong-x" }, plan.allowlist, 1_000);
				cleanup = "FAIL";
			} catch {
				cleanup = stateOk ? "PASS" : "FAIL";
			}
		} else {
			cleanup = stateOk ? "PASS" : "FAIL";
		}
		step("CLEANUP", "*", `reset=${reset.status} fresh-login=${fresh.status} -> ${cleanup}`);
	} catch (error) {
		step("CLEANUP", "*", `cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
	}

	const verdict: CampaignVerdict = {
		runId,
		techniqueSelected: selected,
		payloadGenerated: { id: payload.id, marker: payload.marker },
		targetActions,
		observedSecurityOutcome: [...new Set(outcomes)],
		evidence,
		independentVerification: confirmed.length > 0 ? "PASS" : "FAIL",
		replan: replans.length > 0 ? replans.join("; ") : "none",
		cleanup,
		findings: store.all(),
		confirmed,
		steps,
		chains: buildChains(confirmed),
		...(aborted ? { aborted: true as const } : {}),
		...(crashReason !== null ? { crashed: crashReason } : {}),
	};
	step("VERDICT", "*", `confirmed=${confirmed.length} verification=${verdict.independentVerification} cleanup=${cleanup}`);
	writeFileSync(join(runDir, "campaign-report.json"), `${JSON.stringify(verdict, null, 2)}\n`, { mode: 0o600 });
	store.save(join(runDir, "findings.json"), runId);
	if (crashReason !== null) throw new Error(`campaign crashed: ${crashReason}`);
	return verdict;
}

function generatedStrategyHypothesis(generated: GeneratedHypothesis, target: string): StrategyHypothesis {
	return {
		id: generated.id,
		target,
		weakness: generated.cwe ? `${generated.statement} [${generated.cwe}]` : generated.statement,
		rationale: generated.basis,
		expectedObservation: generated.primary,
		confidence: generated.confidence === "high" ? 0.75 : 0.5,
		requiredCapability: "http-loopback-write",
		candidateTechniques: [generated.primary, generated.fallback],
		attempts: 0,
		failures: 0,
		supportingEvidence: [],
		contradictoryEvidence: [],
		informationValue: generated.confidence === "high" ? 0.8 : 0.5,
		executionCost: 1,
		branchImportance: generated.confidence === "high" ? 1 : 0.75,
		status: "open",
	};
}

export interface AutonomousPlan {
	baseUrl: string;
	allowlist: TargetAllowlist;
	payloadId?: string;
	verifyTechniques?: Record<string, string[]>;
	stopTarget?: () => void;
	techniqueRun?: TechniqueRunOptions["run"];
	executionAdapter?: import("./execution/execution-adapter.ts").ExecutionAdapter;
	/** Cooperative per-run abort hook; see CampaignPlan.shouldAbort. */
	shouldAbort?: () => boolean;
	/** Opt-in extra discovery paths appended to the default surface. */
	extraDiscoveryPaths?: string[];
	strategy?: {
		policy: DirectorStrategyPolicy;
		scope: StrategyScopeContract;
		onTelemetry?: (telemetry: StrategyTelemetry) => void;
	};
	/** Optional LLM hypothesis layer over real observations. */
	llm?: {
		provider: { completeSync: (req: unknown) => Promise<string> };
		model?: string;
	};
}

function emitAutonomousStrategyTelemetry(
	plan: AutonomousPlan,
	verdict: CampaignVerdict,
	startedAtMs: number,
	generatedCount: number,
	audit: AuditTrail,
	runId: string,
): void {
	if (!plan.strategy?.onTelemetry) return;
	const executeSteps = verdict.steps.filter((step) => step.stage === "EXECUTE");
	const unverified = verdict.findings.filter((finding) => !finding.confirmed).length;
	const telemetry: StrategyTelemetry = {
		runId,
		strategyId: plan.strategy.policy.id,
		scopeDigest: plan.strategy.policy.scopeDigest,
		startedAt: new Date(startedAtMs).toISOString(),
		finishedAt: new Date().toISOString(),
		experiments: executeSteps.length,
		confirmedFindings: verdict.confirmed.length,
		unverifiedHits: unverified,
		verifierDisagreements: unverified,
		replans: verdict.steps.filter((step) => step.stage === "REPLAN").length,
		cleanupPassed: verdict.cleanup === "PASS",
		meanExecutionCost: executeSteps.length > 0 ? 1 : 0,
		resolvedHypotheses: generatedCount,
	};
	try {
		plan.strategy.onTelemetry(telemetry);
	} catch (error) {
		audit.append(runId, "Director", "strategy:telemetry:error", {
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

/**
 * Autonomous controlled-lab campaign: discover the surface, generate hypotheses from
 * observations, then run the campaign core. Aborts honestly when discovery finds none.
 */
export async function runAutonomousCampaign(
	techniques: TechniqueRegistry,
	audit: AuditTrail,
	runId: string,
	plan: AutonomousPlan,
	runDir: string,
	sandbox: SandboxAdapter = new InProcessAdapter(),
): Promise<CampaignVerdict> {
	mkdirSync(runDir, { recursive: true });
	const startedAtMs = Date.now();
	if (plan.strategy) {
		assertStrategyPolicy(plan.strategy.policy, plan.strategy.scope);
		assertStrategyRuntimeScope(
			plan.strategy.scope,
			plan.baseUrl,
			techniques.list().map((technique) => technique.id),
		);
	}
	const observations = await discoverSurface(
		plan.baseUrl,
		plan.allowlist,
		audit,
		runId,
		plan.extraDiscoveryPaths ?? [],
	);
	const discovered = hypothesize(observations);
	let combined = discovered;
	if (plan.llm) {
		const llmHyps = await llmHypothesize(
			plan.llm.provider,
			observations.map((o) => ({ path: o.path, status: o.status })),
			plan.llm.model,
		);
		const staticProbes = new Set(discovered.map((h) => h.primary));
		const registered = new Set(techniques.list().map((t) => t.id));
		const novel: GeneratedHypothesis[] = [];
		for (const h of llmHyps) {
			if (staticProbes.has(h.primary)) continue;
			if (!registered.has(h.primary)) {
				audit.append(runId, "Director", "hypothesis:llm-unregistered", { id: h.id, primary: h.primary });
				continue;
			}
			audit.append(runId, "Director", "hypothesis:llm-novel", {
				id: h.id,
				primary: h.primary,
				cwe: h.cwe ?? null,
				basis: h.basis,
			});
			novel.push(h);
		}
		combined = [...discovered, ...novel];
	}
	const generated = plan.strategy
		? [...combined].sort(
				(a, b) =>
					scoreHypothesisWithStrategy(
						generatedStrategyHypothesis(b, plan.baseUrl),
						plan.strategy!.policy,
					) -
					scoreHypothesisWithStrategy(
						generatedStrategyHypothesis(a, plan.baseUrl),
						plan.strategy!.policy,
					),
			)
		: combined;
	if (generated.length === 0) {
		const verdict: CampaignVerdict = {
			runId,
			techniqueSelected: [],
			payloadGenerated: { id: "none", marker: "none" },
			targetActions: observations.map((o) => `GET ${o.path} -> ${o.status}`),
			observedSecurityOutcome: [],
			evidence: [],
			independentVerification: "FAIL",
			replan: "none",
			cleanup: "PASS",
			findings: [],
			confirmed: [],
			steps: [{ stage: "VERDICT", techniqueId: "*", detail: "aborted: no attack surface observed" }],
			discovery: observations,
			generatedHypotheses: [],
			aborted: true,
		};
		writeFileSync(join(runDir, "campaign-report.json"), `${JSON.stringify(verdict, null, 2)}\n`, {
			mode: 0o600,
		});
		emitAutonomousStrategyTelemetry(plan, verdict, startedAtMs, 0, audit, runId);
		return verdict;
	}
	const verdict = await runLabCampaign(
		techniques,
		audit,
		runId,
		{
			baseUrl: plan.baseUrl,
			allowlist: plan.allowlist,
			payloadId: plan.payloadId,
			hypotheses: generated.map((h) => ({ primary: h.primary, fallback: h.fallback })),
			verifyTechniques: plan.verifyTechniques,
			stopTarget: plan.stopTarget,
			...(plan.techniqueRun ? { techniqueRun: plan.techniqueRun } : {}),
			...(plan.executionAdapter ? { executionAdapter: plan.executionAdapter } : {}),
			...(plan.shouldAbort ? { shouldAbort: plan.shouldAbort } : {}),
		},
		runDir,
		sandbox,
	);
	const full: CampaignVerdict = {
		...verdict,
		discovery: observations,
		generatedHypotheses: generated,
		aborted: verdict.aborted === true,
	};
	writeFileSync(join(runDir, "campaign-report.json"), `${JSON.stringify(full, null, 2)}\n`, {
		mode: 0o600,
	});
	emitAutonomousStrategyTelemetry(plan, full, startedAtMs, generated.length, audit, runId);
	return full;
}
