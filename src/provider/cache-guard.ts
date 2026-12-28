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

import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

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

export const CACHE_BREAK_LEDGER = join(homedir(), ".svelka", "cache-breaks.jsonl");
export const CACHE_TELEMETRY_LEDGER = join(homedir(), ".svelka", "cache-telemetry.jsonl");

// ── Hashing (djb2 over JSON; no deps, stable across Bun/Node) ──────────────

function hashOf(data: unknown): number {
	const s = typeof data === "string" ? data : JSON.stringify(data) ?? "";
	let h = 5381;
	for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
	return h;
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
	const systemHash = hashOf(snap.system);
	const tools = snap.tools ?? [];
	const toolsHash = hashOf(tools);
	const toolNames = tools.map((t, i) => snapshotToolName(t, i));
	const knobsHash = hashOf([snap.model, snap.thinking ?? null, snap.temperature ?? null]);
	const systemChars = snap.systemChars ?? 0;
	const messages = snap.messages ?? [];
	const messageCount = messages.length;
	const serializedMessages = JSON.stringify(messages);
	const messageChars = serializedMessages.length;
	const messageFullHash = hashOf(serializedMessages);

	appendTelemetry({
		ts: new Date().toISOString(), phase: "prompt", requestId: snap.requestId, key, model: snap.model,
		systemHash, toolsHash, knobsHash, systemChars, messageCount, messageChars, messageFullHash,
	});

	const prev = tracked.get(key);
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
		: messageCount > prev.messageCount &&
			hashOf(messages.slice(0, prev.messageCount)) === prev.messageFullHash;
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
	for (let i = 0; i < tools.length; i++) m.set(names[i] as string, hashOf(tools[i]));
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
): string | null {
	const state = tracked.get(key);
	appendTelemetry({
		ts: new Date().toISOString(), phase: "usage", requestId, key,
		cacheRead: cacheReadTokens, cacheMiss: cacheCreationTokens,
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

function appendTelemetry(entry: Record<string, unknown>): void {
	try {
		if (process.env.NODE_ENV === "test") return;
		mkdirSync(join(homedir(), ".svelka"), { recursive: true });
		appendFileSync(CACHE_TELEMETRY_LEDGER, `${JSON.stringify(entry)}\n`);
	} catch {}
}

function appendLedger(entry: Record<string, unknown>): void {
	try {
		if (process.env.NODE_ENV === "test") return; // keep test runs out of the real ledger
		mkdirSync(join(homedir(), ".svelka"), { recursive: true });
		appendFileSync(CACHE_BREAK_LEDGER, `${JSON.stringify(entry)}\n`);
	} catch {
		// Ledger is best-effort; a full disk must never break the agent loop.
	}
}
