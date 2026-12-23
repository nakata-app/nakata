// End-to-end TTFT decomposition probe (MEASUREMENT ONLY).
//
// A passive, process-global sink that providers push timestamped MARKERS into.
// Zero-cost unless SVELKA_TTFT=1 (or enable() called): mark() returns immediately
// when disabled, so it is safe to leave the (tiny) marker calls in the hot path.
//
// It does NOT change any behavior. It only records WHEN each stage happened so a
// benchmark can attribute the pre-first-token wait to a concrete stage instead of
// inferring it. Stages the provider API cannot expose are recorded as UNOBSERVABLE
// by simply never being marked — the reporter labels absent stages explicitly and
// never interpolates.
//
// Marker vocabulary (per provider turn/attempt):
//   dispatch_start   request construction done, about to hand off to the SDK/fetch
//   request_sent     the SDK create()/fetch() call has been invoked (stage 3)
//   stream_open      create()/fetch() resolved = response object/headers in hand
//                    (first byte for raw fetch; SDK-abstracted for the OpenAI SDK)
//   first_event      first stream chunk of ANY kind arrived from the wire
//   first_content    first text/thinking/tool_call delta surfaced to the engine
//   stream_end       provider generator completed (done/error)
//
// Each marker carries optional metadata (provider, model, endpoint, attempt,
// tokens, cache) merged into the attempt record.

export type LatencyStage =
	| "dispatch_start"
	| "request_sent"
	| "stream_open"
	| "first_event"
	| "first_content"
	| "stream_end";

export interface LatencyMeta {
	requestId?: string;
	provider?: string;
	model?: string;
	endpoint?: string;
	attempt?: number;
	streaming?: boolean;
	inputTokens?: number;
	outputTokens?: number;
	cachedTokens?: number;
	/** Stages the current provider CANNOT observe (recorded, never inferred). */
	unobservable?: LatencyStage[];
	note?: string;
}

export interface LatencyMark {
	stage: LatencyStage;
	/** performance.now() at the moment of marking. */
	at: number;
	meta?: LatencyMeta;
}

let active = process.env.SVELKA_TTFT === "1";
let sink: LatencyMark[] = [];

export function enableLatencyProbe(on = true): void {
	active = on;
}
/** Push a marker. No-op (single boolean check) when disabled. */
export function mark(stage: LatencyStage, meta?: LatencyMeta): void {
	if (!active) return;
	sink.push({ stage, at: performance.now(), meta });
}

/** Drain and clear all markers recorded so far. */
export function drainLatencyMarks(): LatencyMark[] {
	const out = sink;
	sink = [];
	return out;
}

export function resetLatencyProbe(): void {
	sink = [];
}
