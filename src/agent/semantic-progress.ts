import { createHash } from "node:crypto";
import type { ToolCall } from "../types/core.ts";
import type { ToolResult } from "./tool-execution.ts";

export interface ProgressObservation {
	tool: string;
	input: unknown;
	result: ToolResult;
}

export interface ProgressState {
	turn: number;
	intentDigest: string;
	evidenceDigest: string;
	productive: boolean;
}

export interface SemanticStall {
	stalled: boolean;
	streak: number;
	reason: string;
}

const VOLATILE_KEY = /^(id|uuid|timestamp|time|date|nonce|request_?id|tool_?call_?id)$/i;

const NORMALIZE_SCAN_LIMIT = 16_384;

/** Remove execution-specific metadata without hiding diagnostic evidence. */
function normalizeText(value: string): string {
	let source = value;
	if (source.length > NORMALIZE_SCAN_LIMIT) {
		const firstNonWs = source.search(/\S/);
		if (firstNonWs === -1) return "";
		source = source.slice(firstNonWs, firstNonWs + NORMALIZE_SCAN_LIMIT);
	}
	return source
		.replace(/(?:\/private)?\/var\/folders\/[^/\s]+\/[^/\s]+\/T\/(?:run|tmp|test|pytest|bun)[-_][^/\s]+/gi, "<temp>")
		.replace(/(?:\/private)?\/tmp\/(?:run|tmp|test|pytest|bun)[-_][^/\s]+/gi, "<temp>")
		.replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/gi, "<timestamp>")
		.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
		.replace(/\breceipt:[a-z0-9-]{12,}\b/gi, "<receipt>")
		.replace(/\b(?:req|obs|trace|span)[_-][a-z0-9]{4,}(?:[-_][a-z0-9]+)*\b/gi, "<request-id>")
		.replace(/\b0x[0-9a-f]{8,}\b/gi, "<address>")
		.replace(/\b(?=[0-9a-f]{12,}\b)(?=[0-9a-f]*[a-f])[0-9a-f]{12,}\b/gi, "<digest>")
		.replace(/\bpid\b\s*(?:[:=]\s*|\s+)\d+\b/gi, "pid=<pid>")
		.replace(/\[\s*\d+(?:\.\d+)?\s*(?:ns|µs|us|ms|s|sec(?:onds?)?)\s*\]/gi, "[<duration>]")
		.replace(/\b(duration|elapsed|time|took)\s*[:=]\s*\d+(?:\.\d+)?\s*(?:ns|µs|us|ms|s|sec(?:onds?)?)\b/gi, "$1=<duration>")
		.replace(/\bin\s+\d+(?:\.\d+)?\s*(?:ns|µs|us|ms|s|sec(?:onds?)?)\b/gi, "in <duration>")
		.replace(/\b\d+(?:\.\d+)?\s*(?:ns|µs|us|ms|s|sec(?:onds?)?)\b/gi, "<duration>")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 1200);
}

function normalize(value: unknown, depth = 0, visiting = new WeakSet<object>()): unknown {
	if (depth > 6) return "<depth>";
	if (typeof value === "string") return normalizeText(value);
	if (value && typeof value === "object") {
		if (visiting.has(value)) return "<circular>";
		visiting.add(value);
		const normalized = Array.isArray(value)
			? value.map(item => normalize(item, depth + 1, visiting))
			: Object.fromEntries(Object.entries(value)
				.filter(([key]) => !VOLATILE_KEY.test(key))
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([key, item]) => [key, normalize(item, depth + 1, visiting)]));
		visiting.delete(value);
		return normalized;
	}
	return value;
}

/** Canonicalize a parallel turn without losing its call/evidence pairing. */
function digestEntries(entries: readonly unknown[]): string {
	const canonical = entries.map(entry => JSON.stringify(normalize(entry))).sort();
	return createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 24);
}

export function observeProgress(turn: number, calls: readonly ToolCall[], results: readonly ToolResult[]): ProgressState {
	const intentEntries: unknown[] = new Array(calls.length);
	const evidenceEntries: unknown[] = new Array(calls.length);
	let productive = false;
	for (let index = 0; index < calls.length; index++) {
		const call = calls[index]!;
		const result = results[index] ?? { content: "<pending>", isError: true };
		const normTool = normalize(call.name, 1);
		const normInput = normalize(call.input, 1);
		intentEntries[index] = { input: normInput, tool: normTool };
		evidenceEntries[index] = {
			input: normInput,
			ok: result.isError !== true,
			result: normalizeText(result.content),
			tool: normTool,
		};
		if (!productive && result.isError !== true && result.content.search(/\S/) !== -1) {
			productive = true;
		}
	}
	const intentDigest = digestEntries(intentEntries);
	const evidenceDigest = digestEntries(evidenceEntries);
	return { turn, intentDigest, evidenceDigest, productive };
}

/** Returns a semantic stall only when the agent repeats the same intent AND receives the same evidence. */
export function updateSemanticStall(history: readonly ProgressState[], current: ProgressState, threshold = 2): SemanticStall {
	if (threshold < 1) return { stalled: false, streak: 0, reason: "disabled" };
	let streak = 1;
	for (let index = history.length - 1; index >= 0; index--) {
		const previous = history[index]!;
		if (previous.intentDigest !== current.intentDigest || previous.evidenceDigest !== current.evidenceDigest) break;
		streak++;
	}
	return {
		stalled: streak >= threshold,
		streak,
		reason: streak >= threshold
			? `semantic execution state repeated for ${streak} turns without new evidence`
			: "progress state changed or has not repeated enough",
	};
}
