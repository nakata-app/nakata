import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { lstatSync, readFileSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { profileMemoryNamespace } from "../profile/runtime.ts";
import { findExecutable } from "../utils/executable.ts";
import type { FetchLike } from "./mnemonics-turn.ts";
import { withDirLock } from "../utils/dir-lock.ts";
import { atomicWriteFile } from "../utils/atomic-write.ts";
import { assertNoSymlinkAncestors } from "../utils/private-path.ts";
import { openDaemonLogFd, startLogTail } from "./mnemonics-progress.ts";
import { closeSync } from "node:fs";

const DEFAULT_URL = "http://127.0.0.1:7810";
const HEALTH_TIMEOUT_MS = 200;
const HEALTH_POSITIVE_TTL_MS = 10_000;
const HEALTH_NEGATIVE_BASE_MS = 5_000;
const HEALTH_NEGATIVE_MAX_MS = 30_000;
const STARTUP_BUDGET_MS = 800;
const BACKGROUND_READY_BUDGET_MS = 15_000;
const WARMUP_TIMEOUT_MS = 60_000;
let implicitPublishedUrl: string | undefined;

interface HealthCacheEntry {
	healthy: boolean;
	expiresAt: number;
	failures: number;
}

let healthCacheByFetch = new WeakMap<FetchLike, Map<string, HealthCacheEntry>>();
let warmedByFetch = new WeakMap<FetchLike, Set<string>>();

export function resetMnemonicsDaemonCacheForTests(): void {
	healthCacheByFetch = new WeakMap();
	warmedByFetch = new WeakMap();
}

function getHealthMap(fetchImpl: FetchLike): Map<string, HealthCacheEntry> {
	let map = healthCacheByFetch.get(fetchImpl);
	if (!map) {
		map = new Map();
		healthCacheByFetch.set(fetchImpl, map);
	}
	return map;
}

function getWarmedSet(fetchImpl: FetchLike): Set<string> {
	let set = warmedByFetch.get(fetchImpl);
	if (!set) {
		set = new Set();
		warmedByFetch.set(fetchImpl, set);
	}
	return set;
}

export interface MnemonicsDaemonResult {
	url: string;
	started: boolean;
	ready: boolean;
}

interface SpawnedDaemon {
	pid?: number;
	unref(): void;
	once?(event: "error", listener: () => void): unknown;
}

type SpawnLike = (
	command: string,
	args: string[],
	options: {
		detached: boolean;
		stdio: "ignore" | ["ignore", "ignore", "ignore" | number];
		env: NodeJS.ProcessEnv;
	},
) => SpawnedDaemon;

export interface EnsureMnemonicsDaemonOptions {
	signal?: AbortSignal;
	log?: (message: string) => void;
	fetchImpl?: FetchLike;
	spawnImpl?: SpawnLike;
	findExecutableImpl?: (name: string) => string | null;
	sleepImpl?: (ms: number) => Promise<void>;
	startupBudgetMs?: number;
	startupHome?: string;
}

function spawnOnce(
	port: number,
	dataPath: string,
	start: () => SpawnedDaemon,
	home = homedir(),
): boolean {
	const base = join(home, ".svelka", "locks", `mnemonics-startup-${port}`);
	const state = `${base}.json`;
	assertNoSymlinkAncestors(state, "mnemonics startup");
	assertNoSymlinkAncestors(`${base}.lock`, "mnemonics startup");
	return withDirLock(`${base}.lock`, () => {
		try {
			const stat = lstatSync(state);
			if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) throw new Error("invalid startup ownership");
			const owner = JSON.parse(readFileSync(state, "utf8")) as { pid?: number };
			if (!Number.isSafeInteger(owner.pid) || owner.pid! <= 0) throw new Error("invalid startup owner");
			try {
				process.kill(owner.pid!, 0);
				return false;
			} catch (error) {
				// EPERM and unknown errors do not prove death. Only ESRCH allows
				// recovery; an unhealthy but living daemon must never be replaced.
				if ((error as NodeJS.ErrnoException).code !== "ESRCH") return false;
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		const token = randomUUID();
		atomicWriteFile(state, JSON.stringify({ pid: process.pid, token, dataPath }));
		let child: ReturnType<typeof start>;
		try {
			child = start();
		} catch (error) {
			rmSync(state, { force: true });
			throw error;
		}
		atomicWriteFile(state, JSON.stringify({ pid: child.pid ?? process.pid, token, dataPath }));
		child.once?.("error", () => {
			try {
				assertNoSymlinkAncestors(state, "mnemonics startup");
				withDirLock(`${base}.lock`, () => {
					if (JSON.parse(readFileSync(state, "utf8")).token === token) rmSync(state, { force: true });
				}, 0);
			} catch { /* preserve unknown ownership rather than deleting another peer */ }
		});
		child.unref();
		return true;
	}, 0);
}

function readOwnerPid(port: number, home = homedir()): number | null {
	const state = join(home, ".svelka", "locks", `mnemonics-startup-${port}.json`);
	try {
		assertNoSymlinkAncestors(state, "mnemonics startup");
		const stat = lstatSync(state);
		if (!stat.isFile() || stat.size > 4096) return null;
		const owner = JSON.parse(readFileSync(state, "utf8")) as { pid?: number };
		return Number.isSafeInteger(owner.pid) && owner.pid! > 0 ? owner.pid! : null;
	} catch {
		return null;
	}
}

function ownsDataPath(port: number, dataPath: string, home = homedir()): boolean {
	const state = join(home, ".svelka", "locks", `mnemonics-startup-${port}.json`);
	try {
		assertNoSymlinkAncestors(state, "mnemonics startup");
		const stat = lstatSync(state);
		if (!stat.isFile() || stat.size > 4096) return false;
		const owner = JSON.parse(readFileSync(state, "utf8")) as { pid?: number; dataPath?: string };
		if (!Number.isSafeInteger(owner.pid) || owner.pid! <= 0 || owner.dataPath !== dataPath) return false;
		process.kill(owner.pid!, 0);
		return true;
	} catch { return false; }
}

function memoryEnabled(): boolean {
	return process.env.SVELKA_MEMORY_PER_TURN !== "0";
}

function normalizedUrl(raw: string | undefined): string {
	return (raw?.trim() || DEFAULT_URL).replace(/\/+$/, "");
}

function isLocalUrl(url: string): boolean {
	try {
		const parsed = new URL(url);
		return (
			parsed.protocol === "http:" &&
			(parsed.hostname === "127.0.0.1" ||
				parsed.hostname === "localhost" ||
				parsed.hostname === "::1")
		);
	} catch {
		return false;
	}
}

function portFromUrl(url: string): number | null {
	try {
		const parsed = new URL(url);
		if (!isLocalUrl(url)) return null;
		const port = Number.parseInt(parsed.port || "80", 10);
		return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
	} catch {
		return null;
	}
}

async function sleepDefault(ms: number): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, ms));
}

async function healthy(
	url: string,
	fetchImpl: FetchLike,
	signal?: AbortSignal,
): Promise<boolean> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
	const onAbort = (): void => controller.abort(signal?.reason);
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		const response = await fetchImpl(`${url}/health`, {
			method: "GET",
			signal: controller.signal,
		});
		return response.ok;
	} catch {
		return false;
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	}
}

async function waitUntilHealthy(
	url: string,
	fetchImpl: FetchLike,
	budgetMs: number,
	sleepImpl: (ms: number) => Promise<void>,
	signal?: AbortSignal,
): Promise<boolean> {
	const deadline = Date.now() + Math.max(0, budgetMs);
	for (;;) {
		if (signal?.aborted) return false;
		if (await healthy(url, fetchImpl, signal)) return true;
		if (Date.now() >= deadline) break;
		await sleepImpl(80);
	}
	return false;
}

async function warmup(
	url: string,
	fetchImpl: FetchLike,
	warmupKey: string,
	signal?: AbortSignal,
): Promise<void> {
	const warmed = getWarmedSet(fetchImpl);
	if (warmed.has(warmupKey)) return;
	warmed.add(warmupKey);

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), WARMUP_TIMEOUT_MS);
	const onAbort = (): void => controller.abort(signal?.reason);
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		await fetchImpl(`${url}/warmup`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ ns: profileMemoryNamespace() }),
			signal: controller.signal,
		});
	} catch {
		// Best-effort: retrieval itself remains fail-open.
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	}
}

function warmupKeyFor(
	url: string,
	explicitUrl: string | undefined,
	port: number | null,
	dataPath: string,
	home?: string,
): string {
	if (explicitUrl) return `${url}\0explicit`;
	const pid = port ? (readOwnerPid(port, home) ?? 0) : 0;
	return `${url}\0pid:${pid}\0${dataPath}`;
}

export async function ensureMnemonicsDaemon(
	options: EnsureMnemonicsDaemonOptions = {},
): Promise<MnemonicsDaemonResult | null> {
	if (!memoryEnabled()) return null;

	const fetchImpl = options.fetchImpl ?? fetch;
	const spawnImpl: SpawnLike =
		options.spawnImpl ??
		((command, args, spawnOptions) => spawn(command, args, spawnOptions));
	const lookup = options.findExecutableImpl ?? ((name) => findExecutable(name));
	const sleepImpl = options.sleepImpl ?? sleepDefault;
	const configuredUrl = process.env.SVELKA_MNEMONICS_URL?.trim();
	const explicitUrl = configuredUrl === implicitPublishedUrl ? undefined : configuredUrl;
	if (!explicitUrl && configuredUrl) delete process.env.SVELKA_MNEMONICS_URL;
	const url = normalizedUrl(explicitUrl);
	const dataPath = resolve(process.env.MNEMONICS_PATH?.trim() || join(homedir(), ".mnemonics"));
	const implicitCommand = explicitUrl
		? null
		: (process.env.SVELKA_MNEMONICS_COMMAND?.trim() || lookup("mnemonics"));
	const port = portFromUrl(url);
	const cacheKey = `${url}\0${dataPath}\0${options.startupHome ?? ""}\0${explicitUrl ? "explicit" : "implicit"}`;
	const healthMap = getHealthMap(fetchImpl);
	const now = Date.now();
	const cached = healthMap.get(cacheKey);

	// An executable and HTTP 200 do not attest the store behind a shared port.
	// Never publish an implicit URL until its launch ownership matches our path.
	if (explicitUrl) {
		process.env.SVELKA_MNEMONICS_URL = url;
	}

	if (cached && now < cached.expiresAt) {
		if (cached.healthy) {
			if (!explicitUrl && (!port || !ownsDataPath(port, dataPath, options.startupHome))) {
				healthMap.delete(cacheKey);
				if (implicitPublishedUrl === url) implicitPublishedUrl = undefined;
				delete process.env.SVELKA_MNEMONICS_URL;
				options.log?.("[memory] Mnemonics endpoint has no matching data-path ownership; implicit memory disabled");
				return { url, started: false, ready: false };
			}
			process.env.SVELKA_MNEMONICS_URL = url;
			if (!explicitUrl) implicitPublishedUrl = url;
			void warmup(url, fetchImpl, warmupKeyFor(url, explicitUrl, port, dataPath, options.startupHome), options.signal);
			return { url, started: false, ready: true };
		}
		if (explicitUrl) {
			return { url, started: false, ready: false };
		}
		if (!port || !implicitCommand) {
			delete process.env.SVELKA_MNEMONICS_URL;
			return null;
		}
		return { url, started: false, ready: false };
	}

	const recordFailure = (): void => {
		if (options.signal?.aborted) return;
		const prevFailures = cached && !cached.healthy ? cached.failures : 0;
		const failures = prevFailures + 1;
		const backoffMs = Math.min(
			HEALTH_NEGATIVE_MAX_MS,
			HEALTH_NEGATIVE_BASE_MS * Math.pow(2, Math.min(failures - 1, 4)),
		);
		healthMap.set(cacheKey, {
			healthy: false,
			expiresAt: Date.now() + backoffMs,
			failures,
		});
	};

	const recordHealthy = (): void => {
		healthMap.set(cacheKey, {
			healthy: true,
			expiresAt: Date.now() + HEALTH_POSITIVE_TTL_MS,
			failures: 0,
		});
	};

	if (await healthy(url, fetchImpl, options.signal)) {
		if (!explicitUrl && (!port || !ownsDataPath(port, dataPath, options.startupHome))) {
			options.log?.("[memory] Mnemonics endpoint has no matching data-path ownership; implicit memory disabled");
			return { url, started: false, ready: false };
		}
		recordHealthy();
		process.env.SVELKA_MNEMONICS_URL = url;
		if (!explicitUrl) implicitPublishedUrl = url;
		void warmup(url, fetchImpl, warmupKeyFor(url, explicitUrl, port, dataPath, options.startupHome), options.signal);
		return { url, started: false, ready: true };
	}

	// An operator-supplied URL is authoritative. Never spawn a local process to
	// "replace" a remote/unhealthy endpoint.
	if (explicitUrl) {
		recordFailure();
		return { url, started: false, ready: false };
	}

	const command = implicitCommand;
	if (!port || !command) {
		delete process.env.SVELKA_MNEMONICS_URL;
		recordFailure();
		options.log?.("[memory] Mnemonics unavailable; per-turn memory disabled");
		return null;
	}

	let started = false;
	const logPath = join(options.startupHome ?? homedir(), ".svelka", "logs", "mnemonics-daemon.log");
	const logFd = openDaemonLogFd(logPath);
	const stopTail = logFd === null ? null : startLogTail(logPath);
	try {
		started = spawnOnce(port, dataPath, () => spawnImpl(
			command,
			[
				"serve",
				"--port",
				String(port),
				"--path",
				dataPath,
			],
			{
				detached: true,
				stdio: logFd === null ? "ignore" : ["ignore", "ignore", logFd],
				env: { ...process.env },
			},
		), options.startupHome);
	} catch {
		stopTail?.();
		recordFailure();
		options.log?.("[memory] Mnemonics startup ownership unavailable; no daemon started");
		return { url, started: false, ready: false };
	}
	if (logFd !== null) closeSync(logFd);
	if (!started) stopTail?.();
	if (!ownsDataPath(port, dataPath, options.startupHome)) {
		stopTail?.();
		options.log?.("[memory] Mnemonics startup belongs to another data path; implicit memory disabled");
		return { url, started: false, ready: false };
	}
	if (started) {
		healthMap.delete(cacheKey);
	}
	process.env.SVELKA_MNEMONICS_URL = url;
	implicitPublishedUrl = url;

	const startupBudget =
		options.startupBudgetMs === undefined
			? STARTUP_BUDGET_MS
			: Math.max(0, options.startupBudgetMs);
	const ready = await waitUntilHealthy(
		url,
		fetchImpl,
		startupBudget,
		sleepImpl,
		options.signal,
	);

	if (ready) {
		recordHealthy();
		options.log?.("[memory] Mnemonics daemon ready; warming retrieval");
		void warmup(url, fetchImpl, warmupKeyFor(url, explicitUrl, port, dataPath, options.startupHome), options.signal);
	} else {
		recordFailure();
		// Do not hold first render hostage to model/index startup. Keep polling in
		// the background; once the HTTP server is alive, prewarm its encoder.
		void waitUntilHealthy(
			url,
			fetchImpl,
			BACKGROUND_READY_BUDGET_MS,
			sleepImpl,
			options.signal,
		).then((laterReady) => {
			if (laterReady) {
				recordHealthy();
				options.log?.("[memory] Mnemonics daemon became ready");
				void warmup(url, fetchImpl, warmupKeyFor(url, explicitUrl, port, dataPath, options.startupHome), options.signal);
			}
		});
	}
	return { url, started, ready };
}
