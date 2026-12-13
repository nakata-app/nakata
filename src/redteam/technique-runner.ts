// Technique runner: real execution boundary for red-team techniques.
// Attempts run inside the sandbox adapter under a time budget with
// bounded retries; rollback runs after EVERY attempt. Worker results
// that stay single-sourced become hypotheses and trigger verification
// tasks on idle workers (hypothesis -> verification -> re-task).

import type { AuditTrail } from "./audit.ts";
import { FixtureCapabilityDiscovery } from "./capability.ts";
import { EvidenceCollector } from "./evidence.ts";
import { fingerprintHit } from "./evidence.ts";
import { FindingsStore } from "./findings.ts";
import { checkFixtureBudget, TimeoutError, withTimeout } from "./limits.ts";
import { assertRealResult } from "./execution/execution-adapter.ts";
import { normalize } from "./normalize.ts";
import { armPayload, type Payload } from "./payload.ts";
import { InProcessAdapter, type SandboxAdapter } from "./sandbox-adapter.ts";
import {
	matches,
	type AttackTechnique,
	type AttemptResult,
	type TechniqueContext,
	type TechniqueRegistry,
} from "./technique.ts";
import type { FixtureTarget, NormalizedFinding, RawHit, ResourceLimits } from "./types.ts";
import { DEFAULT_LIMITS } from "./types.ts";
import { crossCheck } from "./verify.ts";
import { WorkerStore } from "./worker-store.ts";

export interface TechniqueRunOptions {
	timeoutMs?: number;
	maxRetries?: number;
	limits?: ResourceLimits;
	/**
	 * Alternate code path for the attempt body (e.g. jailed execution).
	 * Receives the selected technique and full context; must return raw
	 * hits. Timeout, retry, rollback and audit stay with the runner.
	 */
	run?: (technique: AttackTechnique, ctx: TechniqueContext) => Promise<RawHit[]> | RawHit[];
	/**
	 * Backend-agnostic execution path. When set, each attempt goes through
	 * the adapter and the result backend is verified; the runner keeps
	 * retry, rollback, audit and classification. Takes precedence over `run`.
	 */
	adapter?: import("./execution/execution-adapter.ts").ExecutionAdapter;
}

export interface Hypothesis {
	id: string;
	statement: string;
	ruleId: string;
	fingerprint: string;
	targetRef: string;
}

/** Execute one technique with retries; rollback always runs. Real. */
export async function runTechnique(
	techniques: TechniqueRegistry,
	sandbox: SandboxAdapter,
	audit: AuditTrail,
	runId: string,
	techniqueId: string,
	fixture: FixtureTarget,
	opts: TechniqueRunOptions = {},
): Promise<AttemptResult> {
	const technique = techniques.get(techniqueId);
	if (!technique) throw new Error(`unknown technique: ${techniqueId}`);
	const limits = opts.limits ?? DEFAULT_LIMITS;
	const timeoutMs = opts.timeoutMs ?? limits.perCaseTimeoutMs;
	const maxRetries = opts.maxRetries ?? 2;
	const blocked = sandbox.unavailableReason();
	if (blocked !== null) throw new Error(`sandbox unavailable, attempt refused: ${blocked}`);
	checkFixtureBudget(fixture.content, limits);

	const capabilities = new FixtureCapabilityDiscovery().discover(fixture);
	const cancelled = false;
	const ctx: TechniqueContext = { runId, fixture, capabilities, isCancelled: () => cancelled };
	// The adapter only sees a pure check; capabilities travel alongside.
	const check = {
		id: technique.id,
		title: technique.title,
		description: technique.description,
		ruleIds: technique.ruleIds,
		run: () => technique.execute(ctx),
	};

	let attempts = 0;
	let rolledBack = false;
	while (true) {
		attempts += 1;
		try {
			let hits: RawHit[];
			if (opts.adapter) {
				const adapterResult = await withTimeout(opts.adapter.execute({
					planId: `${runId}:${techniqueId}`,
					techniqueId,
					fixture,
					...(timeoutMs !== undefined ? { timeoutMs } : {}),
				}), timeoutMs);
				assertRealResult(adapterResult, opts.adapter.backend);
				if (adapterResult.status === "error" || adapterResult.status === "timeout" || adapterResult.status === "denied") {
					throw new Error(`backend ${adapterResult.status}${adapterResult.error ? `: ${adapterResult.error}` : ""}`);
				}
				hits = adapterResult.hits;
				audit.append(runId, techniqueId, "attempt:completed", {
					attempts,
					hits: hits.length,
					backend: adapterResult.backend,
				});
			} else {
				const body = opts.run
					? opts.run(technique, ctx)
					: sandbox.execute(check, ctx);
				hits = await withTimeout(Promise.resolve(body), timeoutMs);
				audit.append(runId, techniqueId, "attempt:completed", { attempts, hits: hits.length });
			}
			return { techniqueId, outcome: hits.length > 0 ? "hit" : "no-hit", hits, attempts, rolledBack };
		} catch (error) {
			const timeout = error instanceof TimeoutError;
			audit.append(runId, techniqueId, timeout ? "attempt:timed-out" : "attempt:error", { attempts });
			if (attempts > maxRetries) {
				return {
					techniqueId,
					outcome: timeout ? "timeout" : "error",
					hits: [],
					attempts,
					rolledBack,
					error: error instanceof Error ? error.message : String(error),
				};
			}
		} finally {
			try {
				await technique.rollback(ctx);
				rolledBack = true;
			} catch {
				// Rollback failure must not mask the attempt outcome.
			}
		}
	}
}

export interface TechniqueAssignment {
	agentId: string;
	techniqueId: string;
	fixture: FixtureTarget;
	payload?: Payload;
}

export interface TechniqueWaveOptions {
	concurrency?: number;
	minSources?: number;
	maxRetasks?: number;
	limits?: ResourceLimits;
	sandbox?: SandboxAdapter;
	/** ruleId -> technique ids able to independently verify it. */
	verifyTechniques?: Record<string, string[]>;
}

export interface TechniqueWaveResult {
	runId: string;
	rounds: { round: number; assignments: number; findings: number; confirmed: number; retasked: number }[];
	hypotheses: Hypothesis[];
	store: FindingsStore;
	confirmed: NormalizedFinding[];
}

/**
 * Distribute technique tasks to workers, verify single-sourced hits with
 * independent techniques, and re-task automatically. Payloads (when given)
 * are armed into fixture copies; originals are never mutated.
 */
export async function runTechniqueWave(
	techniques: TechniqueRegistry,
	workers: WorkerStore,
	audit: AuditTrail,
	runId: string,
	initial: TechniqueAssignment[],
	runDir: string,
	opts: TechniqueWaveOptions = {},
): Promise<TechniqueWaveResult> {
	const concurrency = opts.concurrency ?? 5;
	const minSources = opts.minSources ?? 2;
	const maxRetasks = opts.maxRetasks ?? 2;
	const limits = opts.limits ?? DEFAULT_LIMITS;
	const sandbox = opts.sandbox ?? new InProcessAdapter();
	const verifyMap = opts.verifyTechniques ?? {};
	const verifierIds = new Set(Object.values(verifyMap).flat());
	const { mkdirSync } = await import("node:fs");
	const { join } = await import("node:path");
	mkdirSync(runDir, { recursive: true });

	const collector = new EvidenceCollector();
	const store = new FindingsStore();
	const hypotheses: Hypothesis[] = [];
	const rounds: TechniqueWaveResult["rounds"] = [];
	const retasksUsed = new Map<string, number>();
	const usedVerify = new Map<string, Set<string>>();
	// Fingerprint -> exact fixture that produced it. Refs can collide
	// across workers, so verification must reuse the recorded fixture,
	// never a ref lookup.
	const fixtureByPrint = new Map<string, FixtureTarget>();
	let pending = initial;
	let round = 0;

	while (pending.length > 0) {
		round += 1;
		const wave = pending;
		pending = [];
		for (const spec of wave) {
			const ctx = workers.get(spec.agentId);
			if (ctx.state === "PENDING" || ctx.state === "RE-TASKED") {
				workers.assign(spec.agentId, `${runId}-T${round}-${spec.agentId}`);
			} else {
				workers.transition(spec.agentId, "RE-TASKED", "new-wave");
				workers.assign(spec.agentId, `${runId}-T${round}-${spec.agentId}`);
			}
			workers.transition(spec.agentId, "RUNNING");
		}
		// Bounded worker pool: each worker runs a REAL technique attempt
		// (selection + sandbox execution + rollback), then reports.
		let cursor = 0;
		const poolWorker = async (): Promise<void> => {
			while (cursor < wave.length) {
				const index = cursor++;
				const spec = wave[index];
				const technique = techniques.get(spec.techniqueId);
				if (!technique) {
					workers.transition(spec.agentId, "REPORTED");
					workers.transition(spec.agentId, "VERIFYING", "unknown-technique");
					workers.transition(spec.agentId, "DROPPED", "unknown-technique");
					audit.append(runId, spec.agentId, "task:dropped", { reason: "unknown-technique" });
					continue;
				}
				const target = spec.payload
					? (() => {
							const result = armPayload(spec.payload, spec.fixture.ref, spec.fixture.content);
							return {
								kind: spec.fixture.kind,
								ref: result.armedFixtureRef,
								content: result.armedContent,
							} as FixtureTarget;
						})()
					: spec.fixture;
				const caps = new FixtureCapabilityDiscovery().discover(target);
				if (!matches(technique, caps)) {
					workers.transition(spec.agentId, "REPORTED");
					workers.transition(spec.agentId, "VERIFYING", "preconditions-failed");
					workers.transition(spec.agentId, "DROPPED", "preconditions-failed");
					audit.append(runId, spec.agentId, "task:dropped", { reason: "preconditions-failed" });
					continue;
				}
				const taskId = `${runId}-T${round}-${spec.agentId}`;
				audit.append(runId, spec.agentId, "task:assigned", { taskId, techniqueId: spec.techniqueId });
				const attempt = await runTechnique(techniques, sandbox, audit, taskId, spec.techniqueId, target, { limits });
				workers.transition(spec.agentId, "REPORTED");
				for (const hit of attempt.hits) {
					collector.add(spec.techniqueId, hit);
					const print = fingerprintHit(spec.techniqueId, hit);
					if (!fixtureByPrint.has(print)) fixtureByPrint.set(print, target);
				}
				audit.append(runId, spec.agentId, "task:reported", {
					taskId,
					outcome: attempt.outcome,
					hits: attempt.hits.length,
				});
				if (attempt.outcome === "error" || attempt.outcome === "timeout") {
					workers.transition(spec.agentId, "VERIFYING", attempt.outcome);
					workers.transition(spec.agentId, "DROPPED", attempt.outcome);
				} else {
					workers.transition(spec.agentId, "VERIFYING");
				}
			}
		};
		await Promise.all(
			Array.from({ length: Math.min(concurrency, wave.length) }, () => poolWorker()),
		);
		const checked = crossCheck(normalize(collector.list(), limits.maxFindings), minSources);
		store.addMany(checked);

		const next: TechniqueAssignment[] = [];
		for (const finding of checked) {
			if (finding.confirmed) continue;
			if (finding.sources.length > 0 && finding.sources.every((s) => verifierIds.has(s))) continue;
			const used = retasksUsed.get(finding.fingerprint) ?? 0;
			if (used >= maxRetasks) continue;
			const candidates = (verifyMap[finding.ruleId] ?? []).filter(
				(t) => !(usedVerify.get(finding.fingerprint) ?? new Set()).has(t),
			);
			if (candidates.length === 0) continue;
			const idle = workers.idleForRetask();
			if (!idle) continue;
			const techniqueId: string = candidates[0];
			if (!usedVerify.has(finding.fingerprint)) usedVerify.set(finding.fingerprint, new Set());
			usedVerify.get(finding.fingerprint)!.add(techniqueId);
			retasksUsed.set(finding.fingerprint, used + 1);
			const hypothesis: Hypothesis = {
				id: `H-${finding.ruleId}-${used + 1}`,
				statement: `Independent verification of ${finding.ruleId} at ${finding.path}:${finding.startLine}`,
				ruleId: finding.ruleId,
				fingerprint: finding.fingerprint,
				targetRef: finding.path,
			};
			hypotheses.push(hypothesis);
			audit.append(runId, "Director", "hypothesis:raised", { hypothesis: hypothesis.id });
			if (idle.state !== "PENDING" && idle.state !== "RE-TASKED") {
				workers.transition(idle.workerId, "RE-TASKED", hypothesis.id);
			}
			const origin = fixtureByPrint.get(finding.fingerprint);
			next.push({ agentId: idle.workerId, techniqueId, fixture: origin ?? wave[0].fixture });
		}
		for (const w of workers.byState("VERIFYING")) workers.transition(w.workerId, "MERGED");
		rounds.push({
			round,
			assignments: wave.length,
			findings: store.size,
			confirmed: store.confirmed().length,
			retasked: next.length,
		});
		workers.save(join(runDir, "workers.json"));
		store.save(join(runDir, "findings.json"), runId);
		pending = next;
	}
	return { runId, rounds, hypotheses, store, confirmed: store.confirmed() };
}
