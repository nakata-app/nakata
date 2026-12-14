// OpenAI-compatible SSE stream parsing helpers: inline <think> tag splitting,
// textual <invoke> tool-markup fallback, delta coalescing, and incremental
// tool-call accumulation/sealing.
import { randomUUID } from "node:crypto";
import type { ChatCompletionChunkToolCallDelta } from "./openai-http.ts";
import type { CompletionEvent, ToolCall } from "../types/core.ts";
import { StreamingText } from "../utils/streaming-text.ts";

export const OPEN_THINK = "<think>";
export const CLOSE_THINK = "</think>";
export const STREAM_EVENT_CHARS = 4096;
export const STREAM_EVENT_INTERVAL_MS = 50;
export const TEXT_TOOL_PRELUDE_MAX_CHARS = 64;
export const TEXT_TOOL_OPEN = "<invoke";

function decodeXmlToolValue(value: string): string {
	return value
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&amp;/g, "&");
}

function isTextToolPrelude(text: string): boolean {
	const prelude = text.trim();
	return prelude.length <= TEXT_TOOL_PRELUDE_MAX_CHARS && !prelude.includes("\n\n");
}

export function mayStillBecomeTextToolMarkup(text: string): boolean {
	for (let n = Math.min(TEXT_TOOL_OPEN.length - 1, text.length); n > 0; n--) {
		if (TEXT_TOOL_OPEN.startsWith(text.slice(-n))) return isTextToolPrelude(text.slice(0, -n));
	}
	return isTextToolPrelude(text);
}

export function parseTextToolMarkup(
	text: string,
	allowedToolNames: ReadonlySet<string>,
): ToolCall[] | null {
	const firstInvoke = text.indexOf(TEXT_TOOL_OPEN);
	if (firstInvoke < 0) return null;
	// Models sometimes prefix malformed tool markup with one stray token/label
	// (e.g. "Song"). Do not reinterpret a substantive prose answer as a tool call.
	if (!isTextToolPrelude(text.slice(0, firstInvoke))) return null;

	let rest = text.slice(firstInvoke).trim();
	const calls: ToolCall[] = [];
	while (rest.length > 0) {
		const match = rest.match(/^<invoke\s+name="([^"]+)">([\s\S]*?)<\/invoke>\s*/);
		if (!match) return null;
		const [, name, body] = match;
		if (!allowedToolNames.has(name)) return null;

		const input: Record<string, unknown> = {};
		const parameter = /<parameter\s+name="([^"]+)">([\s\S]*?)<\/parameter>/g;
		let parameterMatch: RegExpExecArray | null;
		while ((parameterMatch = parameter.exec(body)) !== null) {
			input[parameterMatch[1]] = decodeXmlToolValue(parameterMatch[2]);
		}
		// Every non-whitespace byte in the invoke body must be a parameter block.
		if (body.replace(parameter, "").trim() !== "" || Object.keys(input).length === 0)
			return null;

		calls.push({
			id: `text-tool-${randomUUID()}`,
			name,
			input,
		});
		rest = rest.slice(match[0].length).trim();
	}
	return calls.length > 0 ? calls : null;
}

export type ThinkState = { inside: boolean; carry: string };

/** Longest suffix of `s` that is a non-empty proper prefix of `tag` (split-tag carry). */
function partialTagTail(s: string, tag: string): number {
	const max = Math.min(s.length, tag.length - 1);
	for (let k = max; k > 0; k--) {
		if (s.slice(s.length - k) === tag.slice(0, k)) return k;
	}
	return 0;
}

/**
 * Split a streamed content fragment into `text` vs `thinking` events around
 * <think> tags. Stateful so tags split across chunks are carried over; a possible
 * partial tag at the tail is held back until the next fragment (flushed at end).
 */
export function* splitThinkContent(
	fragment: string,
	st: ThinkState,
): Generator<CompletionEvent> {
	st.carry += fragment;
	for (;;) {
		const [tag, kind, next]: [string, "text" | "thinking", boolean] = st.inside
			? [CLOSE_THINK, "thinking", false]
			: [OPEN_THINK, "text", true];
		const i = st.carry.indexOf(tag);
		if (i === -1) {
			const hold = partialTagTail(st.carry, tag);
			const safe = st.carry.slice(0, st.carry.length - hold);
			if (safe) yield { type: kind, content: safe };
			st.carry = hold ? st.carry.slice(st.carry.length - hold) : "";
			return;
		}
		const before = st.carry.slice(0, i);
		if (before) yield { type: kind, content: before };
		st.carry = st.carry.slice(i + tag.length);
		st.inside = next;
	}
}

const DSML_TAG_RE = /<\/?[\uFF5C|]DSML[\uFF5C|][^>\r\n]*>/gi;
const DSML_PARTIAL_HEADER_RE =
	/^<(?:\/?(?:[\uFF5C|](?:D(?:S(?:M(?:L(?:[\uFF5C|][^>\r\n]*)?)?)?)?)?)?)?$/i;
const MAX_DSML_CARRY = 256;

export interface DsmlFilterState {
	carry: string;
	afterTagBoundary: boolean;
	trailingGap: string;
	atLineStart: boolean;
	endsWithSpace: boolean;
}

export function createDsmlFilterState(): DsmlFilterState {
	return {
		carry: "",
		afterTagBoundary: false,
		trailingGap: "",
		atLineStart: true,
		endsWithSpace: false,
	};
}

function recordEmittedSlice(state: DsmlFilterState, text: string): void {
	if (!text) return;
	const last = text[text.length - 1];
	state.atLineStart = last === "\n" || last === "\r";
	state.endsWithSpace = last === " " || last === "\t";
}

function releaseTrailingGap(state: DsmlFilterState): string {
	const gap = state.trailingGap;
	state.trailingGap = "";
	state.afterTagBoundary = false;
	if (!gap) return "";
	let out = gap;
	if (state.atLineStart) {
		out = out.replace(/^[ \t]*\r?\n/, "");
	} else if (state.endsWithSpace) {
		out = out.replace(/^[ \t]+/, "");
	}
	recordEmittedSlice(state, out);
	return out;
}

function flushSafeText(state: DsmlFilterState, text: string): string {
	if (!text) return "";
	if (!state.afterTagBoundary) {
		recordEmittedSlice(state, text);
		return text;
	}
	const wsMatch = text.match(/^[ \t\r\n]+/);
	if (wsMatch) {
		state.trailingGap += wsMatch[0];
		const rest = text.slice(wsMatch[0].length);
		if (!rest) return "";
		const emitted = releaseTrailingGap(state) + rest;
		recordEmittedSlice(state, rest);
		return emitted;
	}
	const emitted = releaseTrailingGap(state) + text;
	recordEmittedSlice(state, text);
	return emitted;
}

/**
 * Strip leaked DeepSeek DSML markup tags (`<｜DSML｜function_calls>`,
 * `</｜DSML｜ parameter>`, ASCII `<|DSML|...>`) from a streamed delta, holding
 * short partial `<...` prefixes across chunk boundaries.
 */
export function filterDsmlChunk(fragment: string, state: DsmlFilterState): string {
	const buf = state.carry + fragment;
	state.carry = "";
	if (!buf) return "";

	let out = "";
	let cursor = 0;
	DSML_TAG_RE.lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = DSML_TAG_RE.exec(buf)) !== null) {
		if (match.index > cursor) {
			out += flushSafeText(state, buf.slice(cursor, match.index));
		}
		state.afterTagBoundary = true;
		state.trailingGap = "";
		cursor = match.index + match[0].length;
	}

	const rem = buf.slice(cursor);
	if (!rem) return out;

	const lastLt = rem.lastIndexOf("<");
	if (lastLt >= 0) {
		const tail = rem.slice(lastLt);
		if (
			tail.length < MAX_DSML_CARRY &&
			!tail.includes("\n") &&
			!tail.includes("\r") &&
			!tail.includes(">") &&
			DSML_PARTIAL_HEADER_RE.test(tail)
		) {
			out += flushSafeText(state, rem.slice(0, lastLt));
			state.carry = tail;
			return out;
		}
	}

	out += flushSafeText(state, rem);
	return out;
}

/** Flush any buffered `<...` carry at stream end without leaking DSML tags. */
export function flushDsmlFilter(state: DsmlFilterState): string {
	const tail = state.carry;
	state.carry = "";
	let out = "";
	if (tail) {
		DSML_TAG_RE.lastIndex = 0;
		const stripped = tail.replace(DSML_TAG_RE, "");
		if (stripped.length < tail.length) {
			state.afterTagBoundary = true;
			state.trailingGap = "";
		}
		if (stripped) {
			out += flushSafeText(state, stripped);
		}
	}
	// Trailing whitespace after a stripped tag at end-of-stream is discarded.
	state.trailingGap = "";
	state.afterTagBoundary = false;
	return out;
}

/** One-shot helper for stripping complete DeepSeek DSML control tags from text. */
export function stripDsmlTags(text: string): string {
	if (!text.includes("<")) return text;
	const state = createDsmlFilterState();
	return filterDsmlChunk(text, state) + flushDsmlFilter(state);
}

/**
 * Coalesce small 1-20 byte SSE text/thinking deltas before yielding through the
 * engine and TUI, flushing on kind switches, first event of a kind, size threshold,
 * or flush interval.
 */
export class StreamEventCoalescer {
	private pendingKind: "text" | "thinking" | null = null;
	private pendingContent = "";
	private pendingSince = 0;
	private readonly flushedKinds = new Set<"text" | "thinking">();

	hasPending(): boolean {
		return this.pendingKind !== null && this.pendingContent.length > 0;
	}

	flushRemainingWaitMs(now = performance.now()): number {
		if (!this.hasPending()) return Number.POSITIVE_INFINITY;
		return Math.max(0, STREAM_EVENT_INTERVAL_MS - (now - this.pendingSince));
	}

	takePending(): CompletionEvent | undefined {
		if (!this.pendingKind || !this.pendingContent) return undefined;
		const event: CompletionEvent = {
			type: this.pendingKind,
			content: this.pendingContent,
		};
		this.flushedKinds.add(this.pendingKind);
		this.pendingKind = null;
		this.pendingContent = "";
		this.pendingSince = 0;
		return event;
	}

	queue(event: CompletionEvent, now = performance.now()): CompletionEvent[] {
		if ((event.type !== "text" && event.type !== "thinking") || !event.content) {
			return [event];
		}
		const ready: CompletionEvent[] = [];
		if (this.pendingKind && this.pendingKind !== event.type) {
			const pending = this.takePending();
			if (pending) ready.push(pending);
		}
		if (!this.pendingKind) {
			this.pendingKind = event.type;
			this.pendingSince = now;
		}
		this.pendingContent += event.content;
		if (
			!this.flushedKinds.has(event.type) ||
			this.pendingContent.length >= STREAM_EVENT_CHARS ||
			now - this.pendingSince >= STREAM_EVENT_INTERVAL_MS
		) {
			const pending = this.takePending();
			if (pending) ready.push(pending);
		}
		return ready;
	}
}

export interface AccumulatedToolCall {
	id: string;
	name: string;
	args: StreamingText;
	thoughtSignature?: string;
}

/**
 * Started tool calls eligible to seal now: index strictly below the highest seen,
 * not already emitted, and not touched in the current chunk (so all fragments are
 * in). Ascending order preserves the stream sequence.
 */
export function sealableIndices(
	toolCalls: Map<number, unknown>,
	emitted: Set<number>,
	maxIndexSeen: number,
	touched: Set<number>,
): number[] {
	return [...toolCalls.keys()]
		.filter((i) => i < maxIndexSeen && !emitted.has(i) && !touched.has(i))
		.sort((a, b) => a - b);
}

/** Finalize an accumulated tool call: parse its JSON args (non-object -> {}). */
export function toToolCall(tc: AccumulatedToolCall): ToolCall {
	// Unparseable/non-object args -> {} + argsError so the engine refuses to
	// execute the call and the model gets told, instead of a silent empty run.
	let input: Record<string, unknown> = {};
	let argsError: string | undefined;
	const raw = tc.args.value();
	if (raw.trim()) {
		try {
			const parsed: unknown = JSON.parse(raw);
			if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
				input = parsed as Record<string, unknown>;
			} else {
				argsError = "arguments JSON is not an object";
			}
		} catch {
			argsError = "arguments JSON is unparseable";
		}
	}
	// Parsed input owns the values now; release the wire fragments immediately.
	tc.args.clear();
	return {
		id: tc.id,
		name: tc.name,
		input,
		...(argsError ? { argsError: `${argsError}: ${raw.slice(0, 512)}` } : {}),
		...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
	};
}

export type StreamToolDelta = ChatCompletionChunkToolCallDelta;

export interface ToolCallAccumulatorState {
	toolCalls: Map<number, AccumulatedToolCall>;
	emitted: Set<number>;
	maxIndexSeen: number;
	lastToolProgressAt: number;
}

/**
 * Fold incoming SSE `delta.tool_calls` fragments into accumulator state, enforcing
 * `toolArgumentLimit`, optionally emitting a throttled `tool_progress` event, and
 * sealing any earlier indices overtaken by a strictly greater index.
 */
export function* applyToolCallDeltas(
	deltas: StreamToolDelta[],
	state: ToolCallAccumulatorState,
	toolArgumentLimit: number,
	now = performance.now(),
): Generator<CompletionEvent> {
	const touched = new Set<number>();
	for (const tc of deltas) {
		const idx = tc.index;
		let existing = state.toolCalls.get(idx);
		if (!existing) {
			existing = {
				id: tc.id ?? "",
				name: tc.function?.name ?? "",
				args: new StreamingText(),
				thoughtSignature: undefined,
			};
			state.toolCalls.set(idx, existing);
		}
		if (tc.id) existing.id = tc.id;
		if (tc.function?.name) existing.name = tc.function.name;
		// Gemini 3.x attaches a thought signature to each tool-call delta
		// (extra_content.google.thought_signature). Capture the first non-empty one
		// so the follow-up turn echoes it back instead of failing with 400.
		const sig = (
			tc as {
				extra_content?: { google?: { thought_signature?: string } };
			}
		).extra_content?.google?.thought_signature;
		if (sig && !existing.thoughtSignature) existing.thoughtSignature = sig;

		const argumentFragment = tc.function?.arguments;
		if (argumentFragment) {
			const nextLength = existing.args.length + argumentFragment.length;
			if (nextLength > toolArgumentLimit) {
				throw new Error(
					`tool arguments exceeded ${toolArgumentLimit} characters ` +
						`for ${existing.name || "unknown tool"}`,
				);
			}
			existing.args.append(argumentFragment);
		}
		if (idx > state.maxIndexSeen) state.maxIndexSeen = idx;
		touched.add(idx);
	}

	// Throttled args-growth ping for the newest touched, still-unsealed call.
	if (now - state.lastToolProgressAt >= 150 && touched.size > 0) {
		const liveIdx = Math.max(...touched);
		const live = state.toolCalls.get(liveIdx);
		if (live && !state.emitted.has(liveIdx) && live.args.length > 0) {
			state.lastToolProgressAt = now;
			yield {
				type: "tool_progress",
				toolProgress: {
					name: live.name,
					chars: live.args.length,
					index: liveIdx,
				},
			};
		}
	}

	// Seal a call only when a STRICTLY GREATER index has appeared AND the call
	// got nothing in THIS chunk, so multi-index announcement chunks stay open.
	for (const idx of sealableIndices(
		state.toolCalls,
		state.emitted,
		state.maxIndexSeen,
		touched,
	)) {
		state.emitted.add(idx);
		yield {
			type: "tool_call",
			toolCall: toToolCall(state.toolCalls.get(idx)!),
		};
	}
}

/** Emit all accumulated tool calls not yet sealed, sorted ascending by index. */
export function* flushRemainingToolCalls(
	state: ToolCallAccumulatorState,
): Generator<CompletionEvent> {
	for (const idx of [...state.toolCalls.keys()]
		.filter((i) => !state.emitted.has(i))
		.sort((a, b) => a - b)) {
		state.emitted.add(idx);
		yield {
			type: "tool_call",
			toolCall: toToolCall(state.toolCalls.get(idx)!),
		};
	}
}
