// Director runtime loop: decompose, assign, collect, cross-check,
// AUTOMATIC re-task, synthesize. Worker states persist to disk after
// every round, so a run is resumable and auditable from its run dir.

import { canDirectorMove } from "../../scratch/red-swarm/lifecycle.ts";
import { WAVES } from "../../scratch/red-swarm/scheduler.ts";
import type { DirectorState } from "../../scratch/red-swarm/types.ts";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runDirectorWave, type DirectorAssignment } from "./agent-interface.ts";
import type { AuditTrail } from "./audit.ts";
import type { TestEngine } from "./engine.ts";
import { FindingsStore } from "./findings.ts";
import type { FixtureTarget, NormalizedFinding, ResourceLimits } from "./types.ts";
import { DEFAULT_LIMITS } from "./types.ts";
import { crossCheck } from "./verify.ts";
import { WorkerStore } from "./worker-store.ts";

export interface SwarmTaskSpec {
	agentId: string;
	pluginId: string;
	fixture: FixtureTarget;
}

export interface DirectorOptions {
	concurrency?: number;
	minSources?: number;
	maxRetasks?: number;
	limits?: ResourceLimits;
	/** ruleId -> plugin ids able to independently confirm it. */
	verifyPlugins?: Record<string, string[]>;
}

export interface SwarmRound {
	round: number;
	assignments: number;
	findings: number;
	confirmed: number;
	retasked: number;
}

export interface SwarmRunResult {
	runId: string;
	rounds: SwarmRound[];
	store: FindingsStore;
	confirmed: NormalizedFinding[];
	workers: ReturnType<WorkerStore["snapshot"]>;
	runDir: string;
}

const FULL: Required<DirectorOptions> = {
	concurrency: 5,
	minSources: 2,
	maxRetasks: 2,
	limits: DEFAULT_LIMITS,
	verifyPlugins: {},
};

function waveOrder(specs: SwarmTaskSpec[]): SwarmTaskSpec[] {
	const rank = new Map<string, number>();
	WAVES.flat().forEach((id, index) => rank.set(id, index));
	return [...specs].sort((a, b) => (rank.get(a.agentId) ?? 999) - (rank.get(b.agentId) ?? 999));
}

export class Director {
	private state: DirectorState = "IDLE";
	private readonly log: DirectorState[] = ["IDLE"];

	constructor(
		private readonly engine: TestEngine,
		private readonly audit: AuditTrail,
		private readonly runId: string,
	) {}

	get currentState(): DirectorState {
		return this.state;
	}

	private move(next: DirectorState): void {
		if (!canDirectorMove(this.state, next)) {
			throw new Error(`illegal director transition ${this.state} -> ${next}`);
		}
		this.state = next;
		this.log.push(next);
		this.audit.append(this.runId, "Director", `director:${next.toLowerCase()}`);
	}

	async runSwarm(
		workers: WorkerStore,
		initial: SwarmTaskSpec[],
		runDir: string,
		opts: DirectorOptions = {},
	): Promise<SwarmRunResult> {
		const o = { ...FULL, ...opts };
		mkdirSync(runDir, { recursive: true });
		this.move("DECOMPOSE");
		const ordered = waveOrder(initial);
		this.audit.append(this.runId, "Director", "run:decomposed", {
			tasks: ordered.length,
			concurrency: o.concurrency,
		});

		const fixtureByPrint = new Map<string, FixtureTarget>();
		const retasksUsed = new Map<string, number>();
		const usedVerify = new Map<string, Set<string>>();
		const allFindings: NormalizedFinding[] = [];
		const store = new FindingsStore();
		const rounds: SwarmRound[] = [];
		let pending: SwarmTaskSpec[] = ordered;
		let round = 0;

		while (pending.length > 0) {
			round += 1;
			this.move("ASSIGN");
			const wave: DirectorAssignment[] = pending.map((s) => ({
				...s,
				taskId: `${this.runId}-R${round}-${s.agentId}`,
			}));
			pending = [];
			for (const spec of wave) {
				const ctx = workers.get(spec.agentId);
				if (ctx.state === "RE-TASKED" || ctx.state === "PENDING") {
					workers.assign(spec.agentId, spec.taskId as string);
				} else {
					// MERGED/DROPPED worker reused for a new round.
					workers.transition(spec.agentId, "RE-TASKED", "new-round");
					workers.assign(spec.agentId, spec.taskId as string);
				}
				workers.transition(spec.agentId, "RUNNING");
			}
			const waveReport = await runDirectorWave(this.engine, this.audit, `${this.runId}-R${round}`, wave, {
				concurrency: o.concurrency,
				limits: o.limits,
			});
			this.move("COLLECT");
			for (const result of waveReport.results) {
				workers.transition(result.agentId, "REPORTED");
				if (result.error || result.timedOut) {
					workers.transition(result.agentId, "VERIFYING", "no-result");
					workers.transition(result.agentId, "DROPPED", result.error ?? "timed-out");
				} else {
					workers.transition(result.agentId, "VERIFYING");
				}
				for (const finding of result.findings) {
					allFindings.push(finding);
					if (!fixtureByPrint.has(finding.fingerprint)) {
						const spec = wave.find((w) => w.agentId === result.agentId);
						if (spec) fixtureByPrint.set(finding.fingerprint, spec.fixture);
					}
				}
			}
			this.move("CROSS_CHECK");
			const checked = crossCheck(allFindings, o.minSources);
			// Same findingId overwrites: the store always holds the latest
			// confirmation status for every fingerprint seen so far.
			store.addMany(checked);

			// Automatic re-task: unconfirmed fingerprints get an independent
			// verifier on an idle worker, up to maxRetasks each. Findings
			// reported ONLY by verifiers are never re-tasked: chasing them
			// would chain new fingerprints forever instead of converging.
			const verifierIds = new Set(Object.values(o.verifyPlugins).flat());
			const next: SwarmTaskSpec[] = [];
			for (const finding of checked) {
				if (finding.confirmed) continue;
				if (finding.sources.length > 0 && finding.sources.every((s) => verifierIds.has(s))) continue;
				const used = retasksUsed.get(finding.fingerprint) ?? 0;
				if (used >= o.maxRetasks) continue;
				const candidates = (o.verifyPlugins[finding.ruleId] ?? []).filter(
					(p) => !(usedVerify.get(finding.fingerprint) ?? new Set()).has(p),
				);
				if (candidates.length === 0) continue;
				const idle = workers.idleForRetask();
				if (!idle) continue;
				const pluginId = candidates[0];
				const fixture = fixtureByPrint.get(finding.fingerprint);
				if (!fixture) continue;
				if (!usedVerify.has(finding.fingerprint)) usedVerify.set(finding.fingerprint, new Set());
				usedVerify.get(finding.fingerprint)!.add(pluginId);
				retasksUsed.set(finding.fingerprint, used + 1);
				if (idle.state !== "PENDING" && idle.state !== "RE-TASKED") {
					workers.transition(idle.workerId, "RE-TASKED", `confirm:${finding.ruleId}`);
				}
				next.push({ agentId: idle.workerId, pluginId, fixture });
			}
			for (const w of workers.byState("VERIFYING")) {
				workers.transition(w.workerId, "MERGED");
			}
			rounds.push({
				round,
				assignments: wave.length,
				findings: store.size,
				confirmed: store.confirmed().length,
				retasked: next.length,
			});
			this.persist(runDir, workers, store, rounds);
			if (next.length > 0) {
				this.move("RE_TASK");
				pending = next;
			}
		}

		this.move("SYNTHESIZE");
		this.persist(runDir, workers, store, rounds);
		this.move("DONE");
		this.persist(runDir, workers, store, rounds);
		return {
			runId: this.runId,
			rounds,
			store,
			confirmed: store.confirmed(),
			workers: workers.snapshot(),
			runDir,
		};
	}

	private persist(runDir: string, workers: WorkerStore, store: FindingsStore, rounds: SwarmRound[]): void {
		workers.save(join(runDir, "workers.json"));
		store.save(join(runDir, "findings.json"), this.runId);
		writeFileSync(
			join(runDir, "run-state.json"),
			`${JSON.stringify({ runId: this.runId, director: this.state, log: this.log, rounds }, null, 2)}\n`,
			{ mode: 0o600 },
		);
	}

	static readRunState(runDir: string): { director: DirectorState; rounds: SwarmRound[] } {
		return JSON.parse(readFileSync(join(runDir, "run-state.json"), "utf8")) as {
			director: DirectorState;
			rounds: SwarmRound[];
		};
	}
}
