// Tier-2 (zero-model-call) observation trimming, token estimation, surrogate-safe
// diagnostic truncation, tool-pair sanitization, 32K temporal-dilation
// compression, and dependency-aware aged tool-result trimming extracted from
// src/agent/compaction.ts.

import type { ConversationMessage, ToolCall } from "../types/core.ts";

export const CHARS_PER_TOKEN = 2.5;
const DEFAULT_KEEP_RECENT = 6;
const DEFAULT_MAX_TOOL_CHARS = 60_000;
const DEFAULT_DILATED_OBSERVATION_CHARS = 2_000;

interface ObjectGuard {
	kind: "obj";
	target: Record<string, unknown>;
	keyCount: number;
	keys: string[];
	vals: unknown[];
}

interface ArrayGuard {
	kind: "arr";
	target: unknown[];
	len: number;
	vals: unknown[];
}

type ContainerGuard = ObjectGuard | ArrayGuard;

interface ToolCallsMemoEntry {
	len: number;
	elements: ToolCall[];
	guards: ContainerGuard[];
	chars: number;
}

const toolCallsLengthCache = new WeakMap<readonly ToolCall[], ToolCallsMemoEntry>();

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (value == null || typeof value !== "object" || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function collectContainerGuards(
	root: unknown,
	guards: ContainerGuard[],
	seen: Set<object>,
	budget: { remaining: number },
	depth: number,
): boolean {
	if (root == null || typeof root !== "object") {
		return typeof root !== "function";
	}
	if (seen.has(root)) return true;
	if (depth > 4 || budget.remaining <= 0) return false;
	if (typeof (root as { toJSON?: unknown }).toJSON === "function") return false;
	seen.add(root);

	if (Array.isArray(root)) {
		const len = root.length;
		if (len > budget.remaining) return false;
		budget.remaining -= len + 1;
		const vals = new Array<unknown>(len);
		for (let i = 0; i < len; i++) {
			const desc = Object.getOwnPropertyDescriptor(root, i);
			if (desc && (desc.get || desc.set)) return false;
			const v = root[i];
			if (!collectContainerGuards(v, guards, seen, budget, depth + 1)) return false;
			vals[i] = v;
		}
		guards.push({ kind: "arr", target: root, len, vals });
		return true;
	}

	if (!isPlainObject(root)) return false;
	const keys = Object.keys(root);
	if (keys.length > budget.remaining) return false;
	budget.remaining -= keys.length + 1;

	const vals = new Array<unknown>(keys.length);
	for (let i = 0; i < keys.length; i++) {
		const k = keys[i]!;
		const desc = Object.getOwnPropertyDescriptor(root, k);
		if (!desc || desc.get || desc.set) return false;
		const v = desc.value;
		if (!collectContainerGuards(v, guards, seen, budget, depth + 1)) return false;
		vals[i] = v;
	}
	guards.push({ kind: "obj", target: root, keyCount: keys.length, keys, vals });
	return true;
}

function guardsValid(guards: readonly ContainerGuard[]): boolean {
	for (let i = 0; i < guards.length; i++) {
		const g = guards[i]!;
		if (g.kind === "arr") {
			const arr = g.target;
			if (arr.length !== g.len) return false;
			for (let j = 0; j < g.len; j++) {
				const v = arr[j];
				const expected = g.vals[j];
				if (v !== expected && !(Number.isNaN(v) && Number.isNaN(expected))) return false;
			}
		} else {
			const obj = g.target;
			if (Object.keys(obj).length !== g.keyCount) return false;
			const { keys, vals } = g;
			for (let j = 0; j < keys.length; j++) {
				const k = keys[j]!;
				if (!Object.hasOwn(obj, k)) return false;
				const v = obj[k];
				const expected = vals[j];
				if (v !== expected && !(Number.isNaN(v) && Number.isNaN(expected))) return false;
			}
		}
	}
	return true;
}

/**
 * Serialized char length of `toolCalls` (`JSON.stringify(toolCalls).length`),
 * memoized per `toolCalls` array reference with an O(k) structural guard
 * covering array length, element identity, `ToolCall` fields, and shallow/nested
 * `input` plain containers so any in-place or reference replacement invalidates immediately.
 */
export function toolCallsJsonLength(toolCalls: readonly ToolCall[]): number {
	const len = toolCalls.length;
	if (len === 0) return 2;
	const cached = toolCallsLengthCache.get(toolCalls);
	if (cached && cached.len === len) {
		let valid = true;
		for (let i = 0; i < len; i++) {
			if (toolCalls[i] !== cached.elements[i]) {
				valid = false;
				break;
			}
		}
		if (valid && guardsValid(cached.guards)) return cached.chars;
	}
	const chars = JSON.stringify(toolCalls).length;
	const elements = new Array<ToolCall>(len);
	const guards: ContainerGuard[] = [];
	const seen = new Set<object>();
	const budget = { remaining: Math.max(128, len * 32) };
	let cacheable = true;
	for (let i = 0; i < len; i++) {
		const tc = toolCalls[i]!;
		if (tc == null || typeof tc !== "object" || !collectContainerGuards(tc, guards, seen, budget, 0)) {
			cacheable = false;
			break;
		}
		elements[i] = tc;
	}
	if (cacheable) {
		toolCallsLengthCache.set(toolCalls, { len, elements, guards, chars });
	}
	return chars;
}

/**
 * Proactive observation-dilation ceiling (arXiv:2610.22192 Section 1 & 3.1):
 * once accumulated tool_result tokens cross 32,000, older observations outside
 * keepRecent are compressed while assistant turn decisions remain intact.
 */
export const OBSERVATION_DILATION_THRESHOLD_TOKENS = 32_000;

/** Rough token estimate for a single ConversationMessage (~2.5 chars/token). */
export function messageTokens(m: ConversationMessage): number {
	let chars = m.content.length;
	if (m.type === "assistant") {
		if (m.thinking) chars += m.thinking.length;
		if (m.toolCalls) chars += toolCallsJsonLength(m.toolCalls);
	}
	if (m.type === "tool_result") {
		chars += m.toolName.length;
	}
	return Math.ceil(chars / CHARS_PER_TOKEN);
}

/** Rough total token estimate across a message list (~2.5 chars/token). */
export function estimateTokens(messages: ConversationMessage[]): number {
	let total = 0;
	for (const m of messages) total += messageTokens(m);
	return total;
}

/** Slice that never ends between a UTF-16 surrogate pair (emoji, CJK). */
function sliceFromStartSafe(s: string, max: number): string {
	if (s.length <= max) return s;
	let end = max;
	const code = s.charCodeAt(end - 1);
	if (code >= 0xd800 && code <= 0xdbff) end -= 1;
	return s.slice(0, end);
}

/** Slice-from-end that never starts on a low surrogate. */
function sliceFromEndSafe(s: string, count: number): string {
	if (s.length <= count) return s;
	let start = s.length - count;
	const code = s.charCodeAt(start);
	if (code >= 0xdc00 && code <= 0xdfff) start += 1;
	return s.slice(start);
}

const DIAGNOSTIC_LINE =
	/\bFAIL(?:ED)?\b|✗|error TS\d+|\b(?:AssertionError|TypeError|ReferenceError)\b|\bExpected:|\bReceived:|Traceback \(most recent call last\):|panicked at|error\[E\d+\]|\bat .+\.(?:ts|tsx|js|py|rs|go):\d+|\bexit code [1-9]\d*|\blint\/[\w/-]+|\.(?:ts|tsx|js|py|rs|go)\(\d+,\d+\): error|\.(?:ts|tsx|js|py|rs|go):\d+:\d+.*(?:error|lint)/i;
const DIAGNOSTIC_PROBE =
	/^.*(?:FAIL(?:ED)?\b|✗|error TS\d+|AssertionError|TypeError:|ReferenceError:|Expected:|Received:|Traceback \(most recent call last\):|panicked at|error\[E\d+\]|\bat .+\.(?:ts|tsx|js|py|rs|go):\d+|exit code [1-9]|lint\/[\w/-]+).*$/gim;

/** Keep full lines, not fragments, from a specified side of a large string. */
function completeEdgeLines(content: string, count: number, side: "head" | "tail"): string {
	if (side === "head") {
		const head = sliceFromStartSafe(content, count);
		const cut = head.lastIndexOf("\n");
		return cut < 0 ? "" : head.slice(0, cut + 1);
	}
	const tail = sliceFromEndSafe(content, count);
	const cut = tail.indexOf("\n");
	return cut < 0 ? "" : tail.slice(cut + 1);
}

/**
 * Shared truncation for regular tool output and context-budget degradation.
 * If no complete diagnostic line occurs in the omitted middle, return the
 * original fast head/tail output byte-for-byte (cache stability).
 */
export function truncateWithDiagnostics(
	content: string,
	maxChars: number,
	contextBudget = false,
): string {
	if (content.length <= maxChars) return content;
	let marker = contextBudget
		? `…[context budget: truncated ${content.length - maxChars} chars]…`
		: `…[truncated ${content.length - maxChars} chars]…`;
	if (contextBudget && marker.length + 1 > maxChars) {
		marker = `…[truncated ${content.length - maxChars} chars]…`;
	}
	if (marker.length + 1 > maxChars) return marker.slice(0, Math.max(0, maxChars));
	const half = Math.max(0, Math.floor((maxChars - marker.length - 1) / 2));
	const fallback = (): string => {
		const head = sliceFromStartSafe(content, half);
		const tail = sliceFromEndSafe(content, half);
		const headCut = head.lastIndexOf("\n");
		const tailCut = tail.indexOf("\n");
		const keepHead = headCut > 0 ? head.slice(0, headCut + 1) : head;
		const keepTail = tailCut >= 0 ? tail.slice(tailCut + 1) : tail;
		return `${keepHead}${marker}\n${keepTail}`;
	};
	if (maxChars < 512 || content.length - half * 2 < 20) return fallback();

	const middleStart = content.indexOf("\n", half) + 1;
	const middleEnd = content.lastIndexOf("\n", content.length - half);
	if (middleStart === 0 || middleEnd <= middleStart) return fallback();
	DIAGNOSTIC_PROBE.lastIndex = middleStart;
	const first = DIAGNOSTIC_PROBE.exec(content);
	if (!first || first.index >= middleEnd || first.index + first[0].length > middleEnd) {
		return fallback();
	}

	const available = maxChars - marker.length * 2 - 3;
	const middleBudget = Math.floor(available * 0.4);
	if (middleBudget <= 0) return fallback();
	const sideBudget = Math.floor((available - middleBudget) / 2);
	const candidates: Array<{ start: number; line: string; priority: number }> = [];
	for (let start = middleStart; start < middleEnd; ) {
		const end = content.indexOf("\n", start);
		if (end < 0 || end > middleEnd) break;
		const line = content.slice(start, end);
		if (line.length <= middleBudget && DIAGNOSTIC_LINE.test(line)) {
			const primary =
				/\bFAIL(?:ED)?\b|✗|error TS\d+|AssertionError|TypeError:|ReferenceError:|Traceback \(most recent call last\):|panicked at|error\[E\d+\]|\blint\//i.test(
					line,
				);
			candidates.push({ start, line, priority: primary ? 2 : 1 });
		}
		start = end + 1;
	}
	if (candidates.length === 0) return fallback();
	const unique = new Set<string>();
	const selected: typeof candidates = [];
	let used = 0;
	for (const candidate of [...candidates].sort(
		(a, b) => b.priority - a.priority || a.start - b.start,
	)) {
		if (unique.has(candidate.line)) continue;
		const cost = candidate.line.length + (selected.length ? 1 : 0);
		if (used + cost > middleBudget) continue;
		unique.add(candidate.line);
		selected.push(candidate);
		used += cost;
	}
	if (selected.length === 0) return fallback();
	selected.sort((a, b) => a.start - b.start);
	const head = completeEdgeLines(content, sideBudget, "head");
	const tail = completeEdgeLines(content, sideBudget, "tail");
	return `${head}${marker}\n${selected.map((candidate) => candidate.line).join("\n")}\n${marker}\n${tail}`;
}

function truncateToolOutput(content: string, maxChars: number): string {
	return truncateWithDiagnostics(content, maxChars);
}

/** Immutably truncate oversized `tool_result` content blocks (Tier-2 compaction). */
export function trimToolOutputs(
	messages: ConversationMessage[],
	maxChars: number = DEFAULT_MAX_TOOL_CHARS,
): ConversationMessage[] {
	return messages.map((m) => {
		if (m.type !== "tool_result") return m;
		if (m.content.length <= maxChars) return m;
		return { ...m, content: truncateToolOutput(m.content, maxChars) };
	});
}

/** Remove orphaned tool_call / tool_result messages after splitting history. */
export function sanitizeToolPairs(messages: ConversationMessage[]): ConversationMessage[] {
	const callIds = new Set<string>();
	for (const m of messages) {
		if (m.type === "assistant" && m.toolCalls) {
			for (const tc of m.toolCalls) callIds.add(tc.id);
		}
	}
	const resultIds = new Set<string>();
	for (const m of messages) {
		if (m.type === "tool_result") resultIds.add(m.toolCallId);
	}

	return messages
		.filter((m) => !(m.type === "tool_result" && !callIds.has(m.toolCallId)))
		.map((m) => {
			if (m.type === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
				const matched = m.toolCalls.filter((tc) => resultIds.has(tc.id));
				if (matched.length < m.toolCalls.length) {
					if (matched.length === 0 && !m.content.trim()) return null;
					return { ...m, toolCalls: matched.length > 0 ? matched : undefined };
				}
			}
			return m;
		})
		.filter((m): m is ConversationMessage => m !== null);
}

export interface RetainWindow {
	/** Keep the most recent N tool_result messages verbatim (default: 6). */
	keepRecent?: number;
	/** Max chars retained for tool results OLDER than the window (default: 4000). */
	maxToolOutputChars?: number;
	/** Optional cap for oversized tool results EVEN WITHIN the recent window. */
	maxRecentToolOutputChars?: number;
	/** Optional cumulative observation-token ceiling (32K guard). */
	observationBudgetTokens?: number;
	dilatedMaxToolOutputChars?: number;
}

/** Count tokens contributed strictly by `tool_result` observations. */
export function observationTokens(messages: readonly ConversationMessage[]): number {
	let total = 0;
	for (const m of messages) {
		if (m.type === "tool_result") total += messageTokens(m);
	}
	return total;
}

/**
 * Compress aged `tool_result` observations when cumulative observation tokens
 * exceed the 32K temporal-dilation threshold (arXiv:2610.22192).
 */
export function compactObservationDilation(
	messages: ConversationMessage[],
	opts?: {
		thresholdTokens?: number;
		keepRecent?: number;
		dilatedMaxChars?: number;
	},
): {
	messages: ConversationMessage[];
	compacted: boolean;
	observationTokensBefore: number;
	observationTokensAfter: number;
} {
	const threshold = opts?.thresholdTokens ?? OBSERVATION_DILATION_THRESHOLD_TOKENS;
	const keepRecent = Math.max(0, opts?.keepRecent ?? DEFAULT_KEEP_RECENT);
	const dilatedMaxChars = Math.max(
		256,
		opts?.dilatedMaxChars ?? DEFAULT_DILATED_OBSERVATION_CHARS,
	);
	const observationTokensBefore = observationTokens(messages);
	if (observationTokensBefore <= threshold) {
		return {
			messages,
			compacted: false,
			observationTokensBefore,
			observationTokensAfter: observationTokensBefore,
		};
	}
	let seenRecent = 0;
	const benign: number[] = [];
	const errors: number[] = [];
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i]!;
		if (m.type !== "tool_result") continue;
		if (seenRecent < keepRecent) {
			seenRecent++;
			continue;
		}
		if (m.content.length > dilatedMaxChars) {
			(m.isError === true ? errors : benign).push(i);
		}
	}
	let observationTokensAfter = observationTokensBefore;
	let compacted = false;
	const compress = (i: number): void => {
		const previous = messages[i]!;
		if (previous.type !== "tool_result") return;
		const next = { ...previous, content: truncateToolOutput(previous.content, dilatedMaxChars) };
		messages[i] = next;
		observationTokensAfter += messageTokens(next) - messageTokens(previous);
		compacted = true;
	};
	for (const i of benign) compress(i);
	for (const i of errors) {
		if (observationTokensAfter <= threshold) break;
		compress(i);
	}
	return {
		messages,
		compacted,
		observationTokensBefore,
		observationTokensAfter,
	};
}

export interface DependencyRetainWindow extends RetainWindow {
	/** Higher cap for aged results whose concrete artifacts are reused later. */
	dependencyMaxToolOutputChars?: number;
}

export type ToolResultTrimMode = "legacy" | "dependency";

export function parseToolResultTrimMode(value: string | undefined): ToolResultTrimMode {
	const mode = value?.trim().toLowerCase() || "legacy";
	if (mode !== "legacy" && mode !== "dependency") throw new Error("INVALID_TOOL_RESULT_TRIM_MODE");
	return mode;
}

function dependencyAnchors(content: string): string[] {
	const anchors = new Set<string>();
	const sources =
		content.length <= 64_000 ? [content] : [content.slice(0, 32_000), content.slice(-32_000)];
	for (const [index, source] of sources.entries()) {
		const cap = sources.length === 2 && index === 0 ? 16 : 32;
		const tokens = source.split(/[\s"'`(){}[\],;:]+/, 4096);
		for (const token of tokens) {
			const clean = token.replace(/^[.]+|[.]+$/g, "");
			if (clean.length < 6 || clean.length > 180) continue;
			const pathLike = clean.includes("/") && /^[A-Za-z0-9_./-]+$/.test(clean);
			const fileLike =
				/\.(?:ts|tsx|js|mjs|json|md|py|rs|go|java|cpp|c|h|yaml|yml|toml|sql)$/.test(clean);
			if (pathLike || fileLike) anchors.add(clean);
			if (anchors.size >= cap) break;
		}
	}
	return [...anchors];
}

function dependencyReferenceIndex(
	messages: readonly ConversationMessage[],
	anchors: ReadonlySet<string>,
) {
	const locations = new Map<string, number[]>();
	const rawLengths: number[] = [];
	const entryMessageIndices: number[] = [];
	const tokenPattern = /[A-Za-z0-9_./-]+/g;
	for (let i = 0; i < messages.length; i++) {
		const m = messages[i]!;
		if (m.type === "tool_result") continue;
		let text = m.content;
		if (m.type === "assistant" && m.toolCalls?.length) {
			text +=
				"\n" +
				JSON.stringify(m.toolCalls.map((call) => ({ name: call.name, input: call.input })));
		}
		const entry = rawLengths.length;
		rawLengths.push(text.length);
		entryMessageIndices.push(i);
		const visible = text.slice(0, 24_000);
		const already = new Set<string>();
		for (const match of visible.matchAll(tokenPattern)) {
			const token = match[0];
			if (!anchors.has(token) || already.has(token)) continue;
			const end = match.index! + token.length;
			if (end === visible.length && end < text.length && /[A-Za-z0-9_./-]/.test(text[end]!)) {
				continue;
			}
			already.add(token);
			let positions = locations.get(token);
			if (!positions) {
				positions = [];
				locations.set(token, positions);
			}
			positions.push(entry);
		}
	}
	const windowEnds = new Int32Array(rawLengths.length);
	let end = 0;
	let rawChars = 0;
	for (let start = 0; start < rawLengths.length; start++) {
		while (end < rawLengths.length && rawChars < 96_000) rawChars += rawLengths[end++]!;
		windowEnds[start] = end;
		rawChars -= rawLengths[start]!;
	}
	return (after: number, candidates: readonly string[]): boolean => {
		let low = 0;
		let high = entryMessageIndices.length;
		while (low < high) {
			const mid = (low + high) >>> 1;
			if (entryMessageIndices[mid]! <= after) low = mid + 1;
			else high = mid;
		}
		if (low >= entryMessageIndices.length) return false;
		const last = windowEnds[low]!;
		for (const candidate of candidates) {
			const positions = locations.get(candidate);
			if (!positions) continue;
			let left = 0;
			let right = positions.length;
			while (left < right) {
				const mid = (left + right) >>> 1;
				if (positions[mid]! < low) left = mid + 1;
				else right = mid;
			}
			if (left < positions.length && positions[left]! < last) return true;
		}
		return false;
	};
}

/**
 * Dependency-aware aged tool-result trimmer: gives older results a larger
 * excerpt when a concrete path/file artifact from that result is referenced by
 * later reasoning or tool arguments.
 */
export function trimAgedToolResultsDependencyAware(
	messages: ConversationMessage[],
	opts?: DependencyRetainWindow,
): ConversationMessage[] {
	const keepRecent = Math.max(0, opts?.keepRecent ?? 6);
	const baseChars = opts?.maxToolOutputChars ?? 4_000;
	const dependencyChars = Math.max(baseChars, opts?.dependencyMaxToolOutputChars ?? 16_000);
	const agedAnchors = new Map<number, string[]>();
	const keys = new Set<string>();
	let seen = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i]!;
		if (message.type !== "tool_result") continue;
		if (seen++ < keepRecent || message.content.length <= baseChars) continue;
		const anchors = dependencyAnchors(message.content);
		if (anchors.length > 0) {
			agedAnchors.set(i, anchors);
			for (const anchor of anchors) keys.add(anchor);
		}
	}
	const containsLaterAnchor = keys.size ? dependencyReferenceIndex(messages, keys) : undefined;
	seen = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i]!;
		if (message.type !== "tool_result") continue;
		if (seen < keepRecent) {
			seen++;
			if (
				opts?.maxRecentToolOutputChars &&
				opts.maxRecentToolOutputChars > 0 &&
				message.content.length > opts.maxRecentToolOutputChars
			) {
				messages[i] = {
					...message,
					content: truncateToolOutput(message.content, opts.maxRecentToolOutputChars),
				};
			}
			continue;
		}
		if (message.content.length <= baseChars) continue;
		const anchors = agedAnchors.get(i);
		const reused =
			anchors !== undefined &&
			containsLaterAnchor !== undefined &&
			containsLaterAnchor(i, anchors);
		const cap = reused ? dependencyChars : baseChars;
		if (message.content.length > cap) {
			messages[i] = { ...message, content: truncateToolOutput(message.content, cap) };
		}
	}
	if (opts?.observationBudgetTokens && opts.observationBudgetTokens > 0) {
		compactObservationDilation(messages, {
			thresholdTokens: opts.observationBudgetTokens,
			keepRecent,
			dilatedMaxChars: opts.dilatedMaxToolOutputChars,
		});
	}
	return messages;
}

/** Bound the in-memory working set in place by trimming oversized aged tool results. */
export function trimAgedToolResults(
	messages: ConversationMessage[],
	opts?: RetainWindow,
): ConversationMessage[] {
	const keepRecent = Math.max(0, opts?.keepRecent ?? 6);
	const maxChars = opts?.maxToolOutputChars ?? 60_000;
	const maxRecentChars = opts?.maxRecentToolOutputChars;
	let seen = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i]!;
		if (m.type !== "tool_result") continue;
		if (seen < keepRecent) {
			seen++;
			if (maxRecentChars && maxRecentChars > 0 && m.content.length > maxRecentChars) {
				messages[i] = { ...m, content: truncateToolOutput(m.content, maxRecentChars) };
			}
			continue;
		}
		if (m.content.length > maxChars) {
			messages[i] = { ...m, content: truncateToolOutput(m.content, maxChars) };
		}
	}
	if (opts?.observationBudgetTokens && opts.observationBudgetTokens > 0) {
		compactObservationDilation(messages, {
			thresholdTokens: opts.observationBudgetTokens,
			keepRecent,
			dilatedMaxChars: opts.dilatedMaxToolOutputChars,
		});
	}
	return messages;
}
