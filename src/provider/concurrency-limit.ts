// Global per-endpoint concurrency limiter.
//
// Why this exists: a single svelka turn fans out to several model callers that
// all hit the SAME provider endpoint concurrently — the main turn, the shadow
// engine (SVELKA_SHADOW_MODEL), the verification agent, BTW side questions and
// goal checks. Cloud endpoints (Ollama Cloud, OpenRouter free routes, etc.)
// rate-limit concurrent requests: 20 parallel calls to a cloud model reliably
// return a handful of 429s. Each caller builds its OWN provider instance, so a
// per-instance limiter would not help — the burst comes from DIFFERENT
// instances. This module keeps ONE semaphore per (type, baseUrl, model) key at
// process scope, so every caller that hits the same endpoint serializes against
// the same cap instead of each firing its own burst.
//
// The cap is a hard ceiling on concurrent in-flight streams per endpoint. It is
// NOT a rate limiter (no per-second budget); it only prevents the pathological
// N-way burst that trips the provider's own 429. Tune with
// SVELKA_MAX_CONCURRENT_REQUESTS (default 4).

import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CompletionEvent, CompletionRequest } from "../types/core.ts";
import { runtimeHome } from "../profile/runtime.ts";
import type { LLMProvider } from "./provider.ts";

const MAX_CONCURRENT = (() => {
	const raw = process.env.SVELKA_MAX_CONCURRENT_REQUESTS?.trim();
	const n = raw ? Number(raw) : NaN;
	return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 4;
})();

interface Slot {
	/** Idempotent: releasing twice is a no-op. */
	release(): void;
}

interface Waiter {
	resolve: (slot: Slot) => void;
	reject: (err: unknown) => void;
	signal?: AbortSignal;
	onAbort?: () => void;
}

interface Semaphore {
	active: number;
	queue: Waiter[];
}

const semaphores = new Map<string, Semaphore>();

const CROSS_PROCESS_POLL_MS = 25;
const GLOBAL_SLOT_HEARTBEAT_MS = 1_000;
const GLOBAL_LOCK_LEASE_HEARTBEAT_MS = 5_000;
const GLOBAL_LOCK_STALE_MS = 30_000;
const MALFORMED_LOCK_STALE_MS = 10 * 60_000;

function processAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function globalSlotDir(key: string): string {
	const digest = createHash("sha256").update(key).digest("hex");
	return join(runtimeHome(), ".nakata", "provider-slots", digest);
}

function staleGlobalLock(path: string): boolean {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as { pid?: number; at?: number };
		if (typeof parsed.pid === "number") {
			if (!processAlive(parsed.pid)) return true;
			const lastHeartbeat = typeof parsed.at === "number" ? parsed.at : statSync(path).mtimeMs;
			return Date.now() - lastHeartbeat > GLOBAL_LOCK_STALE_MS;
		}
		return Date.now() - statSync(path).mtimeMs > MALFORMED_LOCK_STALE_MS;
	} catch {
		try {
			return Date.now() - statSync(path).mtimeMs > MALFORMED_LOCK_STALE_MS;
		} catch {
			return false;
		}
	}
}

function sleepForSlot(signal?: AbortSignal, ms = CROSS_PROCESS_POLL_MS, watchDir?: string): Promise<void> {
	if (signal?.aborted) return Promise.reject(abortError(signal));
	return new Promise((resolve, reject) => {
		let settled = false;
		let watcher: ReturnType<typeof watch> | undefined;
		const cleanup = () => {
			clearTimeout(timer);
			if (watcher) {
				try { watcher.close(); } catch {}
				watcher = undefined;
			}
			signal?.removeEventListener("abort", aborted);
		};
		function done() {
			if (settled) return;
			settled = true;
			cleanup();
			resolve();
		}
		function aborted() {
			if (settled) return;
			settled = true;
			cleanup();
			reject(abortError(signal!));
		}
		const timer = setTimeout(done, ms);
		signal?.addEventListener("abort", aborted, { once: true });
		if (watchDir) {
			try {
				watcher = watch(watchDir, (eventType) => {
					if (eventType === "rename") done();
				});
				watcher.on("error", () => {});
				watcher.unref?.();
			} catch {
				watcher = undefined;
			}
		}
	});
}

function tryAcquireGlobal(key: string): Slot | null {
	const dir = globalSlotDir(key);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	for (let i = 0; i < MAX_CONCURRENT; i++) {
		const path = join(dir, `slot-${i}.lock`);
		try {
			const fd = openSync(path, "wx", 0o600);
			try {
				writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
			} finally {
				closeSync(fd);
			}
			let released = false;
			const heartbeat = setInterval(() => {
				if (released) return;
				try {
					writeFileSync(path, JSON.stringify({ pid: process.pid, at: Date.now() }));
				} catch {}
			}, GLOBAL_LOCK_LEASE_HEARTBEAT_MS);
			heartbeat.unref?.();
			return {
				release: () => {
					if (released) return;
					released = true;
					clearInterval(heartbeat);
					try { unlinkSync(path); } catch {}
				},
			};
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "EEXIST") throw error;
			if (staleGlobalLock(path)) {
				let removed = false;
				try {
					unlinkSync(path);
					removed = true;
				} catch {}
				// A dead owner should not cost a full heartbeat interval. Retry this
				// exact slot immediately after reclaiming it.
				if (removed) {
					i--;
					continue;
				}
			}
		}
	}
	return null;
}

async function acquireGlobal(key: string, signal?: AbortSignal): Promise<Slot> {
	const dir = globalSlotDir(key);
	while (true) {
		if (signal?.aborted) throw abortError(signal);
		const slot = tryAcquireGlobal(key);
		if (slot) return slot;
		await sleepForSlot(signal, CROSS_PROCESS_POLL_MS, dir);
	}
}

function keyFor(type: string, baseUrl: string, model: string): string {
	return `${type}|${baseUrl}|${model}`;
}

function abortError(signal: AbortSignal): unknown {
	return signal.reason ?? new Error("aborted while waiting for provider slot");
}

function makeSlot(key: string): Slot {
	let released = false;
	return {
		release: () => {
			if (released) return;
			released = true;
			release(key);
		},
	};
}

function acquire(key: string, signal?: AbortSignal): Promise<Slot> {
	let state = semaphores.get(key);
	if (!state) {
		state = { active: 0, queue: [] };
		semaphores.set(key, state);
	}
	if (state.active < MAX_CONCURRENT) {
		state.active++;
		return Promise.resolve(makeSlot(key));
	}
	return new Promise<Slot>((resolve, reject) => {
		const waiter: Waiter = { resolve, reject, signal };
		if (signal) {
			if (signal.aborted) {
				reject(abortError(signal));
				return;
			}
			waiter.onAbort = () => {
				removeWaiter(state!, waiter);
				reject(abortError(signal));
			};
			signal.addEventListener("abort", waiter.onAbort, { once: true });
		}
		state!.queue.push(waiter);
	});
}

function removeWaiter(state: Semaphore, waiter: Waiter): void {
	const idx = state.queue.indexOf(waiter);
	if (idx >= 0) state.queue.splice(idx, 1);
}

function release(key: string): void {
	const state = semaphores.get(key);
	if (!state) return;
	state.active--;
	// One freed slot goes to the next non-aborted waiter.
	while (state.active < MAX_CONCURRENT && state.queue.length > 0) {
		const waiter = state.queue.shift()!;
		if (waiter.signal?.aborted) continue; // skip waiters that gave up
		if (waiter.onAbort) waiter.signal?.removeEventListener("abort", waiter.onAbort);
		state.active++;
		waiter.resolve(makeSlot(key));
		return;
	}
	if (state.active === 0 && state.queue.length === 0) {
		semaphores.delete(key);
	}
}

class ConcurrencyLimitedProvider implements LLMProvider {
	readonly type: LLMProvider["type"];
	readonly model: string;
	private readonly key: string;

	constructor(
		private readonly inner: LLMProvider,
		key: string,
	) {
		this.type = inner.type;
		this.model = inner.model;
		this.key = key;
	}

	/** The wrapped provider, for instanceof-style identity checks. */
	unwrap(): LLMProvider {
		return this.inner;
	}

	async *complete(request: CompletionRequest): AsyncGenerator<CompletionEvent> {
		const slot = await acquire(this.key, request.signal);
		let globalSlot: Slot | undefined;
		try {
			let lastHeartbeatAt = 0;
			const slotDir = globalSlotDir(this.key);
			while (!globalSlot) {
				request.signal?.throwIfAborted();
				globalSlot = tryAcquireGlobal(this.key) ?? undefined;
				if (globalSlot) break;
				// Cross-process queueing is healthy backpressure, not a silent provider
				// stall. Surface a wait heartbeat (throttled to 1s) so provider-attempt
				// suspends its first-event watchdog while polling at 25ms (+ fs.watch).
				const now = Date.now();
				if (now - lastHeartbeatAt >= GLOBAL_SLOT_HEARTBEAT_MS) {
					lastHeartbeatAt = now;
					yield {
						type: "retry_wait",
						retryAfterMs: GLOBAL_SLOT_HEARTBEAT_MS,
						waitReason: "provider_slot",
					};
				}
				await sleepForSlot(request.signal, CROSS_PROCESS_POLL_MS, slotDir);
			}
		} catch (error) {
			slot.release();
			throw error;
		}
		// A transport can hang forever while ignoring AbortSignal. In that case the
		// caller has already abandoned this stream, so keeping either local or
		// cross-process slot reserved starves later foreground requests.
		const releaseOnAbort = () => {
			globalSlot?.release();
			slot.release();
		};
		request.signal?.addEventListener("abort", releaseOnAbort, { once: true });
		try {
			yield* this.inner.complete(request);
		} finally {
			request.signal?.removeEventListener("abort", releaseOnAbort);
			globalSlot.release();
			slot.release();
		}
	}

	async completeSync(request: CompletionRequest): Promise<string> {
		const slot = await acquire(this.key, request.signal);
		let globalSlot: Slot | undefined;
		try {
			globalSlot = await acquireGlobal(this.key, request.signal);
			return await this.inner.completeSync(request);
		} finally {
			globalSlot?.release();
			slot.release();
		}
	}

	healthCheck(): Promise<boolean> {
		return this.inner.healthCheck();
	}

	listModels(): Promise<string[]> {
		return this.inner.listModels();
	}
}

/**
 * Wrap a provider so all instances that hit the same (type, baseUrl, model)
 * share one concurrency cap. Pass the endpoint identity explicitly — the
 * LLMProvider interface does not expose baseUrl.
 */
export function withConcurrencyLimit(
	inner: LLMProvider,
	key: string,
): LLMProvider {
	return new ConcurrencyLimitedProvider(inner, key);
}

/** Unwrap a concurrency-limited provider to its inner instance, if wrapped. */
export function unwrapConcurrencyLimit(provider: LLMProvider): LLMProvider {
	return provider instanceof ConcurrencyLimitedProvider
		? provider.unwrap()
		: provider;
}

/** Endpoint identity for the shared semaphore. */
export function concurrencyKey(
	type: string,
	baseUrl: string,
	model: string,
): string {
	return keyFor(type, baseUrl, model);
}
