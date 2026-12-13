// supervisor.ts — swarm supervisor: N worker sürecini spawn eder, izler,
// çökeni restart eder (backoff'lu), sweep scheduler'ı çalıştırır.
//
// Aktif görev sınırı tüm worker'ların ortak SQLite kuyruğunda uygulanır.

import { SwarmQueue } from "./queue.ts";
import { resolve } from "node:path";
import { MAX_SWARM_CONCURRENCY } from "./concurrency.ts";

const WORKER = resolve(import.meta.dir, "../../bin/nakata-swarm-worker.ts");
const SWEEP_INTERVAL_MS = 30_000;
const MAX_LOCAL_WORKER_PROCESSES = 128;

export interface SupervisorOptions {
	dbPath: string;
	workerCount: number;
	/** Worker çökünce yeniden spawn (default true). */
	autoRestart?: boolean;
	/** Toplam süre sınırı ms (default 1 saat). */
	maxRunMs?: number;
	/** Gerçek svelka -p çağrısı (default false → sim). */
	live?: boolean;
	/** Global eşzamanlılık cap'i worker'lara iletilir. */
	maxActiveTurns?: number;
	quiet?: boolean;
}

interface WorkerProc {
	id: string;
	proc: ReturnType<typeof Bun.spawn>;
	restarts: number;
}

export class SwarmSupervisor {
	private queue: SwarmQueue;
	private workers: WorkerProc[] = [];
	private sweepTimer?: ReturnType<typeof setInterval>;
	private stopped = false;
	private restartTimers = new Set<ReturnType<typeof setTimeout>>();

	constructor(private opts: SupervisorOptions) {
		if (!Number.isInteger(opts.workerCount) || opts.workerCount < 1 || opts.workerCount > MAX_LOCAL_WORKER_PROCESSES) {
			throw new Error(`workerCount must be an integer between 1 and ${MAX_LOCAL_WORKER_PROCESSES}; use logical maxActiveTurns up to ${MAX_SWARM_CONCURRENCY} without spawning one OS process per slot`);
		}
		if (opts.maxActiveTurns !== undefined && (!Number.isInteger(opts.maxActiveTurns) || opts.maxActiveTurns < 1 || opts.maxActiveTurns > MAX_SWARM_CONCURRENCY)) {
			throw new Error(`maxActiveTurns must be an integer between 1 and ${MAX_SWARM_CONCURRENCY}`);
		}
		this.queue = new SwarmQueue(opts.dbPath);
	}

	start(): void {
		if (this.stopped || this.workers.length) throw new Error("Supervisor has already started or stopped");
		for (let i = 0; i < this.opts.workerCount; i++) {
			this.spawnWorker(i);
		}
		this.sweepTimer = setInterval(() => {
			try {
				const s = this.queue.sweep();
				if (s.reclaimed > 0 && !this.opts.quiet)
					console.log(JSON.stringify({ supervisor: "sweep", ...s }));
			} catch {
				/* busy — sonraki tik */
			}
		}, SWEEP_INTERVAL_MS);
	}

	private spawnWorker(i: number, restarts = 0): void {
		if (this.stopped) return;
		const id = `w${i}-${crypto.randomUUID()}`;
		const mode = this.opts.live ? "--live" : "--sim";
		const env: Record<string, string> = {};
		env.SWARM_MAX_ACTIVE_TURNS = String(this.opts.maxActiveTurns ?? this.opts.workerCount);
		const proc = Bun.spawn(
			["bun", WORKER, this.opts.dbPath, id, mode, this.opts.quiet ? "--quiet" : "--verbose"],
			{
				stdout: this.opts.quiet ? "ignore" : "inherit",
				stderr: "inherit",
				env: { ...process.env, ...env },
			},
		);
		this.workers[i] = { id, proc, restarts };
		// exit watch: çökerse restart (auto-resume pattern)
		void proc.exited.then((code) => {
			if (this.stopped || this.opts.autoRestart === false || code === 0 || restarts >= 3) return;
			const timer = setTimeout(() => {
				this.restartTimers.delete(timer);
				if (!this.opts.quiet) console.log(JSON.stringify({ supervisor: "restart", worker: id, prevCode: code, restarts: restarts + 1 }));
				this.spawnWorker(i, restarts + 1);
			}, 250 * 2 ** restarts);
			this.restartTimers.add(timer);
		});
	}

	/** Kuyruk tamamen durulana kadar bekle (done+failed == total). */
	async waitDrain(pollMs = 2000): Promise<{ done: number; failed: number; pending: number; running: number }> {
		const t0 = Date.now();
		const maxMs = this.opts.maxRunMs ?? 3_600_000;
		for (;;) {
			await Bun.sleep(pollMs);
			const s = this.queue.stats();
			if (s.pending === 0 && s.running === 0) return s;
			if (Date.now() - t0 > maxMs) return s; // süre doldu — durum neyse o
		}
	}

	shutdown(): void {
		if (this.stopped) return;
		this.stopped = true;
		if (this.sweepTimer) clearInterval(this.sweepTimer);
		for (const timer of this.restartTimers) clearTimeout(timer);
		this.restartTimers.clear();
		for (const w of this.workers) {
			try {
				w.proc.kill();
			} catch {
				/* zaten ölü */
			}
		}
		this.queue.close();
	}
}
