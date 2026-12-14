// Doom-loop signatures: identical tool calls repeated back-to-back mean the
// model is stuck. A call that cannot change state or return information is a
// filler no-op, not an attempt, so it signs differently.

import type { ToolCall } from "../types/core.ts";

/**
 * Doom loop detection: if the same tool with identical arguments is called
 * this many times in a row, the agent is stuck in a loop. Yield an error
 * and stop the run. env override: SVELKA_DOOM_LOOP_THRESHOLD (default 3).
 */
export const DOOM_LOOP_THRESHOLD =
	Number(process.env.SVELKA_DOOM_LOOP_THRESHOLD) || 3;

/** Warn once, then stop only when an unchanged background poll cannot progress. */
export const EMPTY_POLL_STEER_THRESHOLD = 6;
export const EMPTY_POLL_STOP_THRESHOLD = 10;

/** Sort plain-object keys recursively without changing array ordering or JSON omission. */
export function canonicalJson(value: unknown): string | undefined {
	const ancestors = new WeakSet<object>();
	const normalize = (item: unknown): unknown => {
		if (item === null || typeof item !== "object") return item;
		if (ancestors.has(item)) throw new TypeError("Circular tool arguments");
		ancestors.add(item);
		try {
			if (Array.isArray(item)) return item.map(normalize);
			const proto: unknown = Object.getPrototypeOf(item);
			if (proto !== Object.prototype && proto !== null) return item;
			const sorted: Record<string, unknown> = {};
			for (const key of Object.keys(item).sort()) {
				sorted[key] = normalize((item as Record<string, unknown>)[key]);
			}
			return sorted;
		} finally {
			ancestors.delete(item);
		}
	};
	return JSON.stringify(normalize(value));
}

/** Detect the shortest repeated tail pattern (1–4 turns, threshold full cycles). */
export function detectToolLoopCycle(
	history: readonly string[],
	threshold = DOOM_LOOP_THRESHOLD,
): { period: number; cycles: number } | null {
	if (!Number.isInteger(threshold) || threshold < 2 || history.length === 0) return null;
	for (const period of [1, 2, 3, 4]) {
		const span = period * threshold;
		if (history.length < span) continue;
		const tail = history.slice(-span);
		if (period > 1 && tail.slice(0, period).every((signature) => signature === tail[0])) continue;
		if (tail.every((signature, i) => signature === tail[i % period])) {
			return { period, cycles: threshold };
		}
	}
	return null;
}

/**
 * A Bash call that cannot change anything or return information: `true`, `:`,
 * or a bare `echo`. Models emit these as filler when they cannot see the tool
 * they actually need (e.g. a deferred MCP tool that never attached). They
 * must not feed the doom-loop streak as if they were real attempts: the
 * guard's "use the preceding result" steering is meaningless when the
 * preceding result is empty, so the model just loops until the run dies.
 * Pure no-op turns collapse to a constant signature (termination preserved)
 * with their own steering text; mixed turns are signed by the real calls.
 */
const NOOP_BASH_PATTERN = /^(?:true|:|echo(?:\s+("|')\1)?)\s*$/;
function isNoopCall(call: { name: string; input?: unknown }): boolean {
	if (call.name !== "Bash") return false;
	const input = call.input as { command?: unknown } | null | undefined;
	return typeof input?.command === "string" && NOOP_BASH_PATTERN.test(input.command.trim());
}

/**
 * This TURN's whole call set (name+args, order-independent): the unit the
 * doom-loop streak compares across turns. No-op Bash calls (true, :, bare echo)
 * carry no signal: exclude them from the signature so filler never counts as a
 * real attempt. A turn of pure no-ops collapses to a constant (termination
 * preserved) with its own steering text, since "use the preceding result" is
 * meaningless when the preceding result is empty.
 */
export function turnToolSignature(pendingCalls: ToolCall[]): { effectiveCalls: ToolCall[]; allNoop: boolean; turnSignature: string } {
	const effectiveCalls = pendingCalls.filter((c) => !isNoopCall(c));
	const allNoop = effectiveCalls.length === 0;
	const turnSignature = allNoop
		? "__noop__"
		: effectiveCalls
			.map((c) => {
				// Signature only, never crash the loop: a non-serializable input
				// (e.g. circular) must not throw an unhandled error past this
				// generator. Fall back to a stable key-based token.
				let sig: string;
				try {
					sig = canonicalJson(c.input ?? {}) ?? "undefined";
				} catch {
					sig = `[unserializable:${Object.keys(c.input ?? {}).sort().join(",")}]`;
				}
				return `${c.name}:${sig}`;
			})
			.sort()
			.join("|");
	return { effectiveCalls, allNoop, turnSignature };
}
