// Worker runtime state: 49 logical workers with persistent context.
// Every transition is validated against the lifecycle state machine;
// invalid transitions throw instead of silently corrupting state.

import { canWorkerMove } from "../../scratch/red-swarm/lifecycle.ts";
import type { WorkerState } from "../../scratch/red-swarm/types.ts";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface WorkerTransition {
	from: WorkerState;
	to: WorkerState;
	at: string;
	reason?: string;
}

export interface WorkerContext {
	workerId: string;
	dimension: string;
	state: WorkerState;
	taskId: string | null;
	attempts: number;
	history: WorkerTransition[];
}

export class WorkerStore {
	private readonly workers = new Map<string, WorkerContext>();

	private constructor(contexts: WorkerContext[]) {
		for (const ctx of contexts) this.workers.set(ctx.workerId, ctx);
	}

	static fromRegistry(registry: { workers: { id: string; dimension: string }[] }): WorkerStore {
		return new WorkerStore(
			registry.workers.map((w) => ({
				workerId: w.id,
				dimension: w.dimension,
				state: "PENDING" as WorkerState,
				taskId: null,
				attempts: 0,
				history: [],
			})),
		);
	}

	get(workerId: string): WorkerContext {
		const ctx = this.workers.get(workerId);
		if (!ctx) throw new Error(`unknown worker: ${workerId}`);
		return ctx;
	}

	all(): WorkerContext[] {
		return [...this.workers.values()];
	}

	byState(state: WorkerState): WorkerContext[] {
		return this.all().filter((w) => w.state === state);
	}

	get size(): number {
		return this.workers.size;
	}

	transition(workerId: string, to: WorkerState, reason?: string): WorkerContext {
		const ctx = this.get(workerId);
		if (!canWorkerMove(ctx.state, to)) {
			throw new Error(`illegal worker transition ${ctx.state} -> ${to} (${workerId})`);
		}
		const record: WorkerTransition = {
			from: ctx.state,
			to,
			at: new Date().toISOString(),
			...(reason ? { reason } : {}),
		};
		ctx.state = to;
		ctx.history.push(record);
		return ctx;
	}

	assign(workerId: string, taskId: string): WorkerContext {
		const ctx = this.transition(workerId, "ASSIGNED", taskId);
		ctx.taskId = taskId;
		ctx.attempts += 1;
		return ctx;
	}

	/** Idle workers preferred for re-task: validation dimension first. */
	idleForRetask(preferDimension = "validation"): WorkerContext | null {
		const idle = this.all().filter(
			(w) =>
				w.state === "PENDING" ||
				w.state === "VERIFYING" ||
				w.state === "MERGED" ||
				w.state === "DROPPED",
		);
		if (idle.length === 0) return null;
		return idle.find((w) => w.dimension === preferDimension) ?? idle[0];
	}

	snapshot(): WorkerContext[] {
		return this.all().map((w) => ({ ...w, history: [...w.history] }));
	}

	save(path: string): void {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `${JSON.stringify(this.snapshot(), null, 2)}\n`, { mode: 0o600 });
	}

	static load(path: string): WorkerStore {
		const contexts = JSON.parse(readFileSync(path, "utf8")) as WorkerContext[];
		return new WorkerStore(contexts);
	}
}
