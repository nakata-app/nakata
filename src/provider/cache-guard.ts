// Prompt-cache break detection.
//
// Provider-side prompt caching is prefix-based: tools → system → messages. If
// any byte of that prefix changes between calls, the cached prefix is
// invalidated and the whole prompt is re-billed at full price. This module
// watches, per conversation, (a) what we send (the exact wire-level cache
// prefix) and (b) what the API reports back (cache_read_input_tokens), and
// when a real break happens it names the cause instead of leaving a silent
// cost spike.
//
// Two phases, both called from the provider:
//   1. recordPromptState(snapshot)  — pre-call: hash the prefix, diff vs the
//      previous call, stash the diff as the pending explanation.
//   2. checkCacheBreak(key, usage)  — post-call: if cache reads dropped >5%
//      AND >2k tokens, that is a confirmed break; explain it from the pending
//      diff, or fall back to TTL/server-side heuristics when nothing changed
//      client-side.
//
// Tracking key = model + hash(first conversation message). Compaction keeps
// the first user message (preserveFirstUserMessage), so the key survives
// compaction, while concurrent subagents (different first message) get
// isolated baselines and cannot false-positive each other.
//
// Confirmed breaks are appended to ~/.svelka/cache-breaks.jsonl (append-only
// ledger, same discipline as the taint ledger). Console output only under
// SVELKA_DEBUG so the TUI render is never polluted.

import { appendFile, appendFileSync, mkdir, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

// ── Tunables ────────────────────────────────────────────────────────────────

/** Relative drop in cache_read tokens that counts as a break (5%). */
const BREAK_DROP_RATIO = 0.95;
/** Absolute minimum token drop; small wobble is not worth an alert. */
const MIN_BREAK_TOKENS = 2_000;
/** Server-side cache TTLs, for labeling breaks we did not cause. */
const TTL_5MIN_MS = 5 * 60 * 1000;
const TTL_1H_MS = 60 * 60 * 1000;
/** Cap tracked conversations; oldest evicted (Map preserves insert order). */
const MAX_TRACKED = 16;

export const CACHE_BREAK_LEDGER = join(homedir(), ".nakata", "cache-breaks.jsonl");
export const CACHE_TELEMETRY_LEDGER = join(homedir(), ".nakata", "cache-telemetry.jsonl");

// ── Hashing (djb2 + WeakMap object cache with in-place mutation validation) ─

const HASH_SEED = 5381;
const MAX_CACHE_VERIFY_NODES = 512;
const MAX_CACHE_DEPTH = 8;

const longStringHashCache = new Map<string, number>();

function hashStr(s: string, seed = HASH_SEED): number {
	if (seed === HASH_SEED && s.length >= 256 && s.length <= 262_144) {
		const cached = longStringHashCache.get(s);
		if (cached !== undefined) return cached;
	}
	let h = seed;
	for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
	if (seed === HASH_SEED && s.length >= 256 && s.length <= 262_144) {
		if (longStringHashCache.size >= 16) {
			const oldest = longStringHashCache.keys().next().value;
			if (oldest !== undefined) longStringHashCache.delete(oldest);
		}
		longStringHashCache.set(s, h);
	}
	return h;
}

function mixHash(h: number, v: number): number {
	h = ((h << 5) + h + (v & 0xff)) >>> 0;
	h = ((h << 5) + h + ((v >>> 8) & 0xff)) >>> 0;
	h = ((h << 5) + h + ((v >>> 16) & 0xff)) >>> 0;
	h = ((h << 5) + h + ((v >>> 24) & 0xff)) >>> 0;
	return h;
}

function hashOf(data: unknown): number {
	const s = typeof data === "string" ? data : JSON.stringify(data) ?? "";
	return hashStr(s);
}

interface HashResult {
	hash: number;
	chars: number;
}

interface CachedObjectHash {
	hash: number;
	chars: number;
	isArray: boolean;
	keys: string[];
	vals: unknown[];
}

const objectHashCache = new WeakMap<object, CachedObjectHash>();

function isCacheValid(obj: object, budget: { rem: number }): CachedObjectHash | null {
	if (budget.rem <= 0) return null;
	const cached = objectHashCache.get(obj);
	if (!cached) return null;
	budget.rem--;
	if (cached.isArray) {
		if (!Array.isArray(obj) || obj.length !== cached.vals.length) return null;
		for (let i = 0; i < obj.length; i++) {
			const v = obj[i];
			if (!Object.is(v, cached.vals[i])) return null;
			if (typeof v === "object" && v !== null) {
				if (!isCacheValid(v, budget)) return null;
			}
		}
		return cached;
	}
	if (Array.isArray(obj)) return null;
	const rec = obj as Record<string, unknown>;
	let idx = 0;
	for (const k in rec) {
		if (!Object.hasOwn(rec, k)) continue;
		if (idx >= cached.keys.length || k !== cached.keys[idx]) return null;
		const v = rec[k];
		if (!Object.is(v, cached.vals[idx])) return null;
		if (typeof v === "object" && v !== null) {
			if (!isCacheValid(v, budget)) return null;
		}
		idx++;
	}
	if (idx !== cached.keys.length) return null;
	return cached;
}

function hashJsonValue(data: unknown, depth = 0): HashResult {
	if (data === null) return { hash: 0x04000001, chars: 4 };
	const t = typeof data;
	if (t === "string") {
		const s = data as string;
		return { hash: mixHash(0x01000003, hashStr(s)), chars: s.length + 2 };
	}
	if (t === "number") {
		const n = data as number;
		const s = Number.isFinite(n) ? String(n) : "null";
		return { hash: mixHash(0x02000005, hashStr(s)), chars: s.length };
	}
	if (t === "boolean") {
		return data ? { hash: 0x03000007, chars: 4 } : { hash: 0x03000009, chars: 5 };
	}
	if (t !== "object") {
		return { hash: 0x04000001, chars: 4 };
	}

	const obj = data as object;
	if (typeof (obj as { toJSON?: unknown }).toJSON === "function") {
		const s = JSON.stringify(obj) ?? "null";
		return { hash: mixHash(0x0500000b, hashStr(s)), chars: s.length };
	}

	const cached = isCacheValid(obj, { rem: MAX_CACHE_VERIFY_NODES });
	if (cached) return { hash: cached.hash, chars: cached.chars };

	if (depth >= MAX_CACHE_DEPTH) {
		const s = JSON.stringify(obj) ?? "null";
		return { hash: mixHash(0x0500000b, hashStr(s)), chars: s.length };
	}

	if (Array.isArray(obj)) {
		let h = mixHash(0x0600000d, obj.length);
		let chars = 2;
		const vals: unknown[] = new Array(obj.length);
		for (let i = 0; i < obj.length; i++) {
			const v = obj[i];
			vals[i] = v;
			const vt = typeof v;
			const r =
				v === undefined || vt === "function" || vt === "symbol"
					? { hash: 0x04000001, chars: 4 }
					: hashJsonValue(v, depth + 1);
			h = mixHash(h, r.hash);
			chars += r.chars + (i > 0 ? 1 : 0);
		}
		objectHashCache.set(obj, { hash: h, chars, isArray: true, keys: [], vals });
		return { hash: h, chars };
	}

	const rec = obj as Record<string, unknown>;
	let h = 0x0700000f;
	let chars = 2;
	let emitted = 0;
	const keys: string[] = [];
	const vals: unknown[] = [];
	for (const k in rec) {
		if (!Object.hasOwn(rec, k)) continue;
		const v = rec[k];
		keys.push(k);
		vals.push(v);
		const vt = typeof v;
		if (v === undefined || vt === "function" || vt === "symbol") continue;
		const r = hashJsonValue(v, depth + 1);
		h = mixHash(h, hashStr(k));
		h = mixHash(h, r.hash);
		chars += k.length + 3 + r.chars + (emitted > 0 ? 1 : 0);
		emitted++;
	}
	objectHashCache.set(obj, { hash: h, chars, isArray: false, keys, vals });
	return { hash: h, chars };
}

function hashMessagesWithPrefix(
	messages: unknown[],
	prevCount: number,
): { fullHash: number; chars: number; prefixHashAtPrev: number | null } {
	let h = HASH_SEED;
	let chars = 2;
	let prefixHashAtPrev: number | null = prevCount === 0 ? HASH_SEED : null;
	for (let i = 0; i < messages.length; i++) {
		const r = hashJsonValue(messages[i]);
		h = mixHash(h, r.hash);
		chars += r.chars + (i > 0 ? 1 : 0);
		if (i + 1 === prevCount) prefixHashAtPrev = h;
	}
	return { fullHash: h, chars, prefixHashAtPrev };
}

// ── State ───────────────────────────────────────────────────────────────────

export type SnapshotTool = { name?: string; function?: { name?: string } };

function snapshotToolName(tool: SnapshotTool, index: number): string {
	return tool.name ?? tool.function?.name ?? `#${index}`;
}

export interface PromptSnapshot {
	requestId?: string;
	model: string;
	/** The exact wire values that form the cached prefix. */
	system: unknown;
	tools?: SnapshotTool[];
	thinking?: unknown;
	temperature?: unknown;
	/** First conversation message — fallback tracking-key anchor when sessionId is absent. */
	firstMessage?: unknown;
	/** Stable conversation/session identifier for collision-free cache-guard tracking. */
	sessionId?: string;
	/** Rough char size of the system prompt, for the explanation delta. */
	systemChars?: number;
	/** Conversation telemetry only; never changes the outgoing request. */
	messages?: unknown[];
	/** Background prompt-cache keepalive ping. */
	isKeepalive?: boolean;
}

interface TrackedState {
	systemHash: number;
	toolsHash: number;
	perToolHashes: Map<string, number>;
	toolNames: string[];
	knobsHash: number; // model + thinking + temperature folded together
	model: string;
	systemChars: number;
	messageCount: number;
	messageChars: number;
	messageFullHash: number;
	prevCacheRead: number | null;
	lastCallAt: number;
	callCount: number;
	pending: string[] | null; // human-readable causes computed pre-call
	compactionPending: boolean;
}

const tracked = new Map<string, TrackedState>();

function trackingKey(model: string, firstMessage: unknown, sessionId?: string): string {
	const anchor = sessionId && sessionId.trim().length > 0 ? sessionId.trim() : (firstMessage ?? "");
	return `${model}:${hashOf(anchor)}`;
}

// ── Phase 1: pre-call ───────────────────────────────────────────────────────

/** Record the outgoing prompt state; returns the tracking key for phase 2. */
export function recordPromptState(snap: PromptSnapshot): string {
	const key = trackingKey(snap.model, snap.firstMessage, snap.sessionId);
	const systemHash = hashJsonValue(snap.system).hash;
	const tools = snap.tools ?? [];
	const toolsHash = hashJsonValue(tools).hash;
	const toolNames = tools.map((t, i) => snapshotToolName(t, i));
	const knobsHash = hashOf([snap.model, snap.thinking ?? null, snap.temperature ?? null]);
	const systemChars = snap.systemChars ?? 0;
	const messages = snap.messages ?? [];
	const messageCount = messages.length;

	const prev = tracked.get(key);
	const { fullHash: messageFullHash, chars: messageChars, prefixHashAtPrev } =
		hashMessagesWithPrefix(messages, prev ? prev.messageCount : 0);

	appendTelemetry({
		ts: new Date().toISOString(), phase: "prompt", requestId: snap.requestId, key, model: snap.model,
		systemHash, toolsHash, knobsHash, systemChars, messageCount, messageChars, messageFullHash,
	});

	if (snap.isKeepalive && prev) {
		// Keepalive: refreshes lastCallAt to prevent 5-min TTL expiry, but does not
		// advance base conversation message sequence or trigger break analysis.
		prev.lastCallAt = Date.now();
		return key;
	}
	if (!prev) {
		while (tracked.size >= MAX_TRACKED) {
			const oldest = tracked.keys().next().value;
			if (oldest === undefined) break;
			tracked.delete(oldest);
		}
		tracked.set(key, {
			systemHash,
			toolsHash,
			perToolHashes: perToolMap(tools, toolNames),
			toolNames,
			knobsHash,
			model: snap.model,
			systemChars,
			messageCount,
			messageChars,
			messageFullHash,
			prevCacheRead: null,
			lastCallAt: Date.now(),
			callCount: 1,
			pending: null,
			compactionPending: false,
		});
		return key;
	}

	prev.callCount++;
	const causes: string[] = [];
	if (systemHash !== prev.systemHash) {
		const delta = systemChars - prev.systemChars;
		causes.push(`system prompt changed (${delta >= 0 ? "+" : ""}${delta} chars)`);
	}
	if (toolsHash !== prev.toolsHash) {
		const prevSet = new Set(prev.toolNames);
		const newSet = new Set(toolNames);
		const added = toolNames.filter((n) => !prevSet.has(n));
		const removed = prev.toolNames.filter((n) => !newSet.has(n));
		const newHashes = perToolMap(tools, toolNames);
		const changed = toolNames.filter(
			(n) => prevSet.has(n) && newHashes.get(n) !== prev.perToolHashes.get(n),
		);
		const bits: string[] = [];
		if (added.length) bits.push(`+${added.join(",")}`);
		if (removed.length) bits.push(`-${removed.join(",")}`);
		if (changed.length) bits.push(`schema: ${changed.join(",")}`);
		causes.push(`tools changed (${bits.join(" ") || "reordered"})`);
		prev.perToolHashes = newHashes;
	}
	const preservedPrefix = messageCount === prev.messageCount
		? messageFullHash === prev.messageFullHash
		: messageCount > prev.messageCount && prefixHashAtPrev === prev.messageFullHash;
	if (!preservedPrefix) {
		causes.push(`message prefix rewritten (${prev.messageCount}→${messageCount} messages, ${messageChars - prev.messageChars >= 0 ? "+" : ""}${messageChars - prev.messageChars} chars)`);
	}
	if (knobsHash !== prev.knobsHash) {
		causes.push(
			snap.model !== prev.model
				? `model changed (${prev.model} → ${snap.model})`
				: "thinking/temperature knob changed",
		);
	}

	prev.pending = causes.length ? causes : null;
	prev.systemHash = systemHash;
	prev.toolsHash = toolsHash;
	prev.toolNames = toolNames;
	prev.knobsHash = knobsHash;
	prev.model = snap.model;
	prev.systemChars = systemChars;
	prev.messageCount = messageCount;
	prev.messageChars = messageChars;
	prev.messageFullHash = messageFullHash;
	return key;
}

function perToolMap(tools: SnapshotTool[], names: string[]): Map<string, number> {
	const m = new Map<string, number>();
	for (let i = 0; i < tools.length; i++) m.set(names[i] as string, hashJsonValue(tools[i]).hash);
	return m;
}

// ── Phase 2: post-call ──────────────────────────────────────────────────────

/**
 * Compare the reported cache reads against the previous call. Returns the
 * break summary when a confirmed break occurred, else null. Fire-and-forget
 * writes the ledger entry; never throws.
 */
export function checkCacheBreak(
	key: string,
	cacheReadTokens: number,
	cacheCreationTokens: number,
	isKeepalive = false,
	requestId?: string,
	cacheMissTokens = cacheCreationTokens,
): string | null {
	const state = tracked.get(key);
	appendTelemetry({
		ts: new Date().toISOString(), phase: "usage", requestId, key,
		cacheRead: cacheReadTokens, cacheMiss: cacheMissTokens,
		keepalive: isKeepalive || undefined,
	});
	if (!state) return null;

	const now = Date.now();
	const gapMs = now - state.lastCallAt;
	state.lastCallAt = now;

	if (isKeepalive) {
		if (cacheReadTokens > (state.prevCacheRead ?? 0)) {
			state.prevCacheRead = cacheReadTokens;
		}
		return null;
	}

	const prevRead = state.prevCacheRead;
	state.prevCacheRead = cacheReadTokens;
	const pending = state.pending;
	state.pending = null;

	if (prevRead === null) {
		// First observation, or the baseline reset by notifyCompaction: the
		// expected post-compaction drop was already suppressed here, so clear
		// the flag instead of letting it swallow the next real break.
		state.compactionPending = false;
		return null;
	}

	// Compaction legitimately shrinks the prefix; expected drop, reset baseline.
	if (state.compactionPending) {
		state.compactionPending = false;
		return null;
	}

	const drop = prevRead - cacheReadTokens;
	if (cacheReadTokens >= prevRead * BREAK_DROP_RATIO || drop < MIN_BREAK_TOKENS) {
		return null;
	}

	let reason: string;
	if (pending?.length) reason = pending.join(", ");
	else if (gapMs > TTL_1H_MS) reason = "likely 1h TTL expiry (prompt unchanged)";
	else if (gapMs > TTL_5MIN_MS) reason = "likely 5min TTL expiry (prompt unchanged)";
	else reason = "likely server-side eviction (prompt unchanged, gap under TTL)";

	const summary =
		`[PROMPT CACHE BREAK] ${reason} ` +
		`[model=${state.model}, call #${state.callCount}, ` +
		`cache read ${prevRead} → ${cacheReadTokens}, creation ${cacheCreationTokens}]`;

	appendLedger({
		ts: new Date(now).toISOString(),
		model: state.model,
		call: state.callCount,
		prevCacheRead: prevRead,
		cacheRead: cacheReadTokens,
		cacheCreation: cacheCreationTokens,
		droppedTokens: drop,
		gapMs,
		reason,
	});
	if (process.env.SVELKA_DEBUG) console.warn(summary);
	return summary;
}

// ── Lifecycle notifications ─────────────────────────────────────────────────

/** Compaction shrinks the prefix on purpose; suppress the next drop for that model. */
export function notifyCompaction(model: string): void {
	for (const state of tracked.values()) {
		if (state.model === model) {
			state.compactionPending = true;
			state.prevCacheRead = null;
		}
	}
}

/** Test/reset hook. */
export function resetCacheGuard(): void {
	tracked.clear();
}

/** One record per logical completion, including SDK retries and consumer pauses.
 * Usage can arrive before any content (Anthropic) or be absent entirely. */
export function startRequestTiming(requestId: string, provider: string, model: string, keepalive = false) {
	const start = performance.now();
	let ttftMs: number | null = null;
	let ended = false;
	return {
		content() {
			ttftMs ??= performance.now() - start;
		},
		finish(status: "ok" | "error" | "cancelled", inputTokens?: number, outputTokens?: number) {
			if (ended) return;
			ended = true;
			const totalMs = performance.now() - start;
			appendTelemetry({
				ts: new Date().toISOString(), phase: "latency", requestId, model, provider,
				keepalive, status, ttftMs, totalMs, inputTokens, outputTokens,
			});
		},
	};
}

const ensuredDirs = new Set<string>();
const pendingLogLines = new Map<string, string[]>();
let logFlushTimer: ReturnType<typeof setTimeout> | null = null;
let exitHookRegistered = false;
let activeFlushPromise: Promise<void> = Promise.resolve();

function ensureDirAsync(dir: string): Promise<void> {
	if (ensuredDirs.has(dir)) return Promise.resolve();
	return new Promise((resolve) => {
		mkdir(dir, { recursive: true }, (err) => {
			if (!err) ensuredDirs.add(dir);
			resolve();
		});
	});
}

function appendFileAsync(filePath: string, payload: string): Promise<void> {
	return new Promise((resolve) => {
		appendFile(filePath, payload, (err) => {
			if (err && (err as NodeJS.ErrnoException).code === "ENOENT") {
				const dir = dirname(filePath);
				ensuredDirs.delete(dir);
				mkdir(dir, { recursive: true }, (mkErr) => {
					if (!mkErr) ensuredDirs.add(dir);
					appendFile(filePath, payload, () => resolve());
				});
				return;
			}
			resolve();
		});
	});
}

function flushBufferedLogsSync(): void {
	if (logFlushTimer !== null) {
		clearTimeout(logFlushTimer);
		logFlushTimer = null;
	}
	for (const [filePath, lines] of pendingLogLines) {
		if (lines.length === 0) continue;
		const payload = lines.join("");
		lines.length = 0;
		try {
			const dir = dirname(filePath);
			if (!ensuredDirs.has(dir)) {
				mkdirSync(dir, { recursive: true });
				ensuredDirs.add(dir);
			}
			appendFileSync(filePath, payload);
		} catch {}
	}
}

export function flushCacheTelemetry(): Promise<void> {
	if (logFlushTimer !== null) {
		clearTimeout(logFlushTimer);
		logFlushTimer = null;
	}
	const batches: Array<[string, string]> = [];
	for (const [filePath, lines] of pendingLogLines) {
		if (lines.length === 0) continue;
		batches.push([filePath, lines.join("")]);
		lines.length = 0;
	}
	if (batches.length === 0) return activeFlushPromise;
	activeFlushPromise = activeFlushPromise.then(async () => {
		for (const [filePath, payload] of batches) {
			try {
				await ensureDirAsync(dirname(filePath));
				await appendFileAsync(filePath, payload);
			} catch {}
		}
	});
	return activeFlushPromise;
}

function enqueueLogLine(filePath: string, entry: Record<string, unknown>): void {
	try {
		if (process.env.NODE_ENV === "test") return;
		let lines = pendingLogLines.get(filePath);
		if (!lines) {
			lines = [];
			pendingLogLines.set(filePath, lines);
		}
		lines.push(`${JSON.stringify(entry)}\n`);
		if (!exitHookRegistered) {
			exitHookRegistered = true;
			process.once("exit", flushBufferedLogsSync);
		}
		if (logFlushTimer === null) {
			logFlushTimer = setTimeout(() => {
				logFlushTimer = null;
				void flushCacheTelemetry();
			}, 0);
			logFlushTimer.unref?.();
		}
	} catch {}
}

function appendTelemetry(entry: Record<string, unknown>): void {
	enqueueLogLine(CACHE_TELEMETRY_LEDGER, entry);
}

function appendLedger(entry: Record<string, unknown>): void {
	enqueueLogLine(CACHE_BREAK_LEDGER, entry);
}
