// Svelka Advisor — checkpoint/verdict store.
//
// On-disk, atomic, and cross-process safe so a verdict survives a worker restart
// and concurrent readers never see a half-written verdict. Layout under the
// project's .svelka dir (kept SEPARATE from worker session state):
//
//   .svelka/advisor/
//     checkpoints/<id>.json
//     verdicts/<id>.json
//     current                # id of the most recently opened checkpoint
//
// Reuses existing primitives instead of inventing new ones:
//   - atomic write: sibling .tmp + rename (mirrors session/jsonl-store.ts)
//   - locking:      withDirLock (src/utils/dir-lock.ts) around mutations
//
// waitForVerdict polls the verdict file (verdicts are written atomically, so a
// read either sees a complete file or nothing) with timeout + AbortSignal, and
// never deadlocks the worker.

import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { withDirLock } from "../utils/dir-lock.ts";
import type { AdvisorCheckpoint, AdvisorVerdict } from "./types.ts";

export interface AdvisorStoreOptions {
	/** Project root; the store lives under <root>/.svelka/advisor. */
	root: string;
}

const POLL_INTERVAL_MS = 150;

function atomicWriteFile(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const tmp = `${path}.tmp.${process.pid}.${Math.random().toString(36).slice(2)}`;
	writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
	renameSync(tmp, path);
}

function readJson<T>(path: string): T | undefined {
	if (!existsSync(path)) return undefined;
	try {
		return JSON.parse(readFileSync(path, "utf8")) as T;
	} catch {
		// A partial/corrupt file must never be handed to the worker as a verdict.
		return undefined;
	}
}

/**
 * Advisor persistence. One instance per project root. All mutating operations
 * take the advisor dir lock so two processes cannot clobber the `current`
 * pointer or race a verdict write.
 */
export class AdvisorStore {
	private readonly baseDir: string;
	private readonly checkpointsDir: string;
	private readonly verdictsDir: string;
	private readonly currentPath: string;
	private readonly lockDir: string;

	constructor(opts: AdvisorStoreOptions) {
		this.baseDir = join(opts.root, ".svelka", "advisor");
		this.checkpointsDir = join(this.baseDir, "checkpoints");
		this.verdictsDir = join(this.baseDir, "verdicts");
		this.currentPath = join(this.baseDir, "current");
		this.lockDir = join(this.baseDir, ".lock");
	}

	private checkpointPath(id: string): string {
		return join(this.checkpointsDir, `${id}.json`);
	}

	private verdictPath(id: string): string {
		return join(this.verdictsDir, `${id}.json`);
	}

	/** Persist a checkpoint and mark it current. Returns a copy. */
	createCheckpoint(checkpoint: AdvisorCheckpoint): AdvisorCheckpoint {
		return withDirLock(this.lockDir, () => {
			atomicWriteFile(
				this.checkpointPath(checkpoint.id),
				JSON.stringify(checkpoint, null, 2),
			);
			atomicWriteFile(this.currentPath, checkpoint.id);
			return { ...checkpoint };
		});
	}

	/** The most recently opened checkpoint, or undefined. */
	getCurrentCheckpoint(): AdvisorCheckpoint | undefined {
		if (!existsSync(this.currentPath)) return undefined;
		const id = readFileSync(this.currentPath, "utf8").trim();
		if (!id) return undefined;
		return this.getCheckpoint(id);
	}

	/** Fetch a checkpoint by id, or undefined if unknown. */
	getCheckpoint(id: string): AdvisorCheckpoint | undefined {
		return readJson<AdvisorCheckpoint>(this.checkpointPath(id));
	}

	/**
	 * Record a verdict. Rejects a verdict whose checkpointId is unknown (stale).
	 * Idempotent: submitting the same verdict again overwrites atomically and is
	 * a no-op for the worker (getVerdict returns the same shape).
	 * Returns the stored verdict, or throws for an unknown checkpoint.
	 */
	submitVerdict(verdict: AdvisorVerdict): AdvisorVerdict {
		return withDirLock(this.lockDir, () => {
			if (!existsSync(this.checkpointPath(verdict.checkpointId))) {
				throw new Error(
					`AdvisorStore: verdict references unknown checkpoint "${verdict.checkpointId}"`,
				);
			}
			atomicWriteFile(
				this.verdictPath(verdict.checkpointId),
				JSON.stringify(verdict, null, 2),
			);
			return { ...verdict };
		});
	}

	/** Fetch a stored verdict, or undefined if none yet. */
	getVerdict(checkpointId: string): AdvisorVerdict | undefined {
		return readJson<AdvisorVerdict>(this.verdictPath(checkpointId));
	}

	/**
	 * Block until a verdict for `checkpointId` exists, or reject on timeout /
	 * abort. Polls the atomically-written verdict file.
	 *
	 * LOCK LIFECYCLE INVARIANT (reviewer rule R1): this method NEVER holds the
	 * withDirLock while waiting. It only calls the lock-FREE getVerdict() read
	 * inside a cancellable poll. The writer (submitVerdict) takes a SHORT lock
	 * for one atomic write and releases immediately, so a verdict can always be
	 * written WHILE a worker is waiting for it — no writer/waiter deadlock is
	 * possible. atomicWriteFile (tmp + rename) guarantees the poll sees either a
	 * complete verdict or nothing, never a partial file.
	 *
	 * CONCURRENT-CHECKPOINT INVARIANT (reviewer rule R6): waiting is strictly by
	 * `checkpointId`. A late verdict for an OLD checkpoint can never resolve a
	 * wait on a NEWER checkpoint. The `current` pointer is advisory only.
	 *
	 * Every exit path is bounded by timeoutMs or the AbortSignal: it can never
	 * deadlock the agent loop, including during shutdown (abort the signal).
	 */
	async waitForVerdict(
		checkpointId: string,
		opts: { timeoutMs: number; signal?: AbortSignal } = { timeoutMs: 180_000 },
	): Promise<AdvisorVerdict> {
		const deadline = Date.now() + opts.timeoutMs;
		// Fast path: already there.
		const existing = this.getVerdict(checkpointId);
		if (existing) return existing;

		return new Promise<AdvisorVerdict>((resolve, reject) => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const cleanup = (): void => {
				if (timer) clearTimeout(timer);
				opts.signal?.removeEventListener("abort", onAbort);
			};
			const onAbort = (): void => {
				cleanup();
				reject(new Error("AdvisorStore.waitForVerdict: aborted"));
			};
			if (opts.signal?.aborted) return onAbort();
			opts.signal?.addEventListener("abort", onAbort, { once: true });

			const tick = (): void => {
				const v = this.getVerdict(checkpointId);
				if (v) {
					cleanup();
					resolve(v);
					return;
				}
				if (Date.now() >= deadline) {
					cleanup();
					reject(
						new Error(
							`AdvisorStore.waitForVerdict: timeout after ${opts.timeoutMs}ms for ${checkpointId}`,
						),
					);
					return;
				}
				timer = setTimeout(tick, POLL_INTERVAL_MS);
			};
			timer = setTimeout(tick, POLL_INTERVAL_MS);
		});
	}
}
