// ExecutionAdapter: backend-agnostic execution boundary. The orchestration
// layer (runner, campaign, verification) programs against this interface
// only and never names a backend. Jailed and direct backends implement the
// same contract; the backend is chosen by explicit dependency injection.
//
// Backend-independent by design: ExecutionPlan, ExecutionResult, payloads,
// evidence and verification carry no backend fields beyond the provenance
// label, which assertRealResult checks against mock results.

import type { AuditTrail } from "../audit.ts";
import { withTimeout, TimeoutError } from "../limits.ts";
import { InProcessAdapter, type SandboxAdapter } from "../sandbox-adapter.ts";
import type { TechniqueRegistry } from "../technique.ts";
import type { FixtureTarget, RawHit } from "../types.ts";
import { ExecutionJail } from "./execution-jail.ts";
import type { JailPolicy } from "./jail-policy.ts";

export interface ExecutionPlan {
	planId: string;
	techniqueId: string;
	fixture: FixtureTarget;
	timeoutMs?: number;
}

export type BackendStatus = "hit" | "no-hit" | "error" | "timeout" | "denied";

export interface ExecutionResult {
	planId: string;
	techniqueId: string;
	/** Which backend really executed this. Checked, never trusted blindly. */
	backend: string;
	status: BackendStatus;
	hits: RawHit[];
	elapsedMs: number;
	error?: string;
}

export interface ExecutionAdapter {
	readonly backend: string;
	execute(plan: ExecutionPlan): Promise<ExecutionResult>;
}

const KNOWN_BACKENDS = new Set(["direct", "jailed"]);

/** Reject mock/simulated results at the verification boundary. */
export function assertRealResult(result: ExecutionResult, expectedBackend?: string): void {
	if (!KNOWN_BACKENDS.has(result.backend)) {
		throw new Error(`mock execution result rejected (backend=${result.backend})`);
	}
	if (expectedBackend !== undefined && result.backend !== expectedBackend) {
		throw new Error(`backend mismatch: expected ${expectedBackend}, got ${result.backend}`);
	}
}

/** Real in-process backend: runs the technique directly under a timeout. */
export class DirectExecutionAdapter implements ExecutionAdapter {
	readonly backend = "direct";

	constructor(
		private readonly techniques: TechniqueRegistry,
		private readonly sandbox: SandboxAdapter = new InProcessAdapter(),
		private readonly audit: AuditTrail | null = null,
		private readonly runId = "direct",
	) {}

	async execute(plan: ExecutionPlan): Promise<ExecutionResult> {
		const started = Date.now();
		const technique = this.techniques.get(plan.techniqueId);
		if (!technique) {
			return {
				planId: plan.planId,
				techniqueId: plan.techniqueId,
				backend: this.backend,
				status: "error",
				hits: [],
				elapsedMs: Date.now() - started,
				error: `unknown technique: ${plan.techniqueId}`,
			};
		}
		const ctx = {
			runId: plan.planId,
			fixture: plan.fixture,
			capabilities: { targetRef: plan.fixture.ref, capabilities: [] as never[] },
			isCancelled: () => false,
		};
		try {
			const hits = await withTimeout(
				Promise.resolve(this.sandbox.execute({
					id: technique.id,
					title: technique.title,
					description: technique.description,
					ruleIds: technique.ruleIds,
					run: () => technique.execute(ctx as never),
				}, { runId: plan.planId, fixture: plan.fixture, isCancelled: () => false })),
				plan.timeoutMs ?? 5_000,
			);
			this.audit?.append(this.runId, technique.id, "backend:executed", { backend: this.backend });
			return {
				planId: plan.planId,
				techniqueId: plan.techniqueId,
				backend: this.backend,
				status: hits.length > 0 ? "hit" : "no-hit",
				hits,
				elapsedMs: Date.now() - started,
			};
		} catch (error) {
			const timeout = error instanceof TimeoutError;
			return {
				planId: plan.planId,
				techniqueId: plan.techniqueId,
				backend: this.backend,
				status: timeout ? "timeout" : "error",
				hits: [],
				elapsedMs: Date.now() - started,
				error: error instanceof Error ? error.message : String(error),
			};
		}
	}
}

/** Jailed backend: the same contract, executed in a disposable child
 *  process. Optional, never mandatory. */
export class JailedExecutionAdapter implements ExecutionAdapter {
	readonly backend = "jailed";

	constructor(
		private readonly policy: Partial<JailPolicy> & { allowlist: JailPolicy["allowlist"] },
		private readonly audit: AuditTrail | null = null,
		private readonly runId = "jailed",
	) {}

	async execute(plan: ExecutionPlan): Promise<ExecutionResult> {
		const started = Date.now();
		const jail = ExecutionJail.create(
			{ ...this.policy, ...(plan.timeoutMs !== undefined ? { timeoutMs: plan.timeoutMs } : {}) },
			this.audit,
			`${this.runId}:${plan.planId}`,
		);
		try {
			const fixture = plan.fixture as FixtureTarget & { binding?: unknown };
			const result = await jail.execute(plan.techniqueId, {
				kind: plan.fixture.kind,
				ref: plan.fixture.ref,
				content: plan.fixture.content,
				binding: fixture.binding,
			});
			if (result.status === "timeout" || result.status === "denied" || result.status === "failed") {
				return {
					planId: plan.planId,
					techniqueId: plan.techniqueId,
					backend: this.backend,
					status: result.status === "failed" ? "error" : result.status,
					hits: [],
					elapsedMs: Date.now() - started,
					...(result.error ? { error: result.error } : {}),
				};
			}
			const hits = jail.collectEvidence();
			return {
				planId: plan.planId,
				techniqueId: plan.techniqueId,
				backend: this.backend,
				status: hits.length > 0 ? "hit" : "no-hit",
				hits,
				elapsedMs: Date.now() - started,
			};
		} catch (error) {
			return {
				planId: plan.planId,
				techniqueId: plan.techniqueId,
				backend: this.backend,
				status: "error",
				hits: [],
				elapsedMs: Date.now() - started,
				error: error instanceof Error ? error.message : String(error),
			};
		} finally {
			jail.destroy();
		}
	}
}
