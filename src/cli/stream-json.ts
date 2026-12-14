// Machine-readable NDJSON event stream for consumers that cannot parse human
// terminal output (the desktop app, pipelines). One JSON object per stdout
// line, in engine order:
//
//   {"type":"text","content":"..."}
//   {"type":"tool_call","id":"...","name":"...","input":{...}}
//   {"type":"tool_result","id":"...","content":"...","is_error":false}
//   {"type":"error","content":"..."}
//   {"type":"steered","content":"..."}   (a stdin user message was taken in)
//   {"type":"tool_progress","name":"Write","chars":12400,"index":0}
//                                         (a tool call's args still streaming;
//                                          throttled, so a big Write/Edit never
//                                          looks like dead air)
//   {"type":"tool_output","id":"...","chunk":"..."}
//                                         (live partial output of a running
//                                          tool, e.g. Bash stdout; redacted,
//                                          coalesced, display-only)
//   {"type":"result","session_id":"...","is_error":false,...}
//
// Diagnostics (thinking etc.) stay on stderr; exactly one terminal result line
// is emitted per run, so a consumer never blocks on a missing terminator.

import type { EngineEvent } from "../agent/engine.ts";
import { redactSecrets } from "../agent/secret-guard.ts";
import type { TokenUsage } from "../types/core.ts";

export type StreamJsonEventLine =
	| { type: "text"; content: string }
	| {
			type: "tool_call";
			id: string;
			name: string;
			input: Record<string, unknown>;
	  }
	| { type: "tool_result"; id: string; content: string; is_error: boolean }
	| { type: "error"; content: string }
	| { type: "steered"; content: string }
	| { type: "tool_progress"; name: string; chars: number; index: number }
	| { type: "tool_output"; id: string; chunk: string }
	| { type: "status"; content: string };

/** Minimum gap between two tool_progress lines for the same streaming call. */
export const TOOL_PROGRESS_INTERVAL_MS = 250;
/** Coalescing window for live tool output, and the per-line chunk cap (tail
 *  kept: errors usually land last). Display-only, the sealed result is what
 *  the model sees. */
export const TOOL_OUTPUT_INTERVAL_MS = 200;
export const TOOL_OUTPUT_CHUNK_CAP = 4000;

export interface StreamJsonResultLine {
	type: "result";
	session_id: string;
	is_error: boolean;
	stop_reason?: string;
	usage?: TokenUsage;
	context_tokens?: number;
}

/** Map a single EngineEvent to its NDJSON line, or null when it contributes no
 * stdout line (done is represented by the terminal result line instead). */
export function streamJsonEventLine(
	ev: EngineEvent,
): StreamJsonEventLine | null {
	switch (ev.type) {
		case "text":
			if (!ev.content) return null;
			return { type: "text", content: ev.content };
		case "tool_call":
			if (!ev.toolCall) return null;
			return {
				type: "tool_call",
				id: ev.toolCall.id,
				name: ev.toolCall.name,
				input: ev.toolCall.input,
			};
		case "tool_result":
			if (!ev.toolResult) return null;
			return {
				type: "tool_result",
				id: ev.toolResult.toolCallId,
				// Tool-result events carry raw execution output so the engine/model can
				// continue with it. NDJSON is a user-facing/exported surface, therefore
				// apply the same credential guard used by persisted assistant output.
				content: redactSecrets(ev.toolResult.content).text,
				is_error: ev.toolResult.isError ?? false,
			};
		case "tool_progress":
			if (!ev.toolProgress) return null;
			return {
				type: "tool_progress",
				name: ev.toolProgress.name,
				chars: ev.toolProgress.chars,
				index: ev.toolProgress.index,
			};
		case "tool_output": {
			if (!ev.toolOutput?.chunk) return null;
			const chunk = redactSecrets(ev.toolOutput.chunk).text;
			if (!chunk) return null;
			return {
				type: "tool_output",
				id: ev.toolOutput.toolCallId,
				chunk: chunk.length > TOOL_OUTPUT_CHUNK_CAP ? chunk.slice(-TOOL_OUTPUT_CHUNK_CAP) : chunk,
			};
		}
		case "error":
			return { type: "error", content: ev.error ?? "unknown error" };
		case "activity":
			// Only the provider retry/back-off notices: without them a run that
			// is quietly retrying 503s looks like a frozen "Thinking…".
			if (ev.activity?.phase !== "recovering" || !ev.activity.message) return null;
			return { type: "status", content: ev.activity.message };
		case "steered":
			// A mid-run stdin message the engine folded in. Hosts that queue what
			// the user typed (the desktop) drop it from the queue on this line.
			if (!ev.content) return null;
			return { type: "steered", content: ev.content };
		default:
			// thinking / turn_done / usage / done: either diagnostics or
			// folded into the terminal result line; none emit a line of their own.
			return null;
	}
}

export function streamJsonResultLine(
	sessionId: string,
	isError: boolean,
	extra?: { stopReason?: string; usage?: TokenUsage; contextTokens?: number },
): StreamJsonResultLine {
	return {
		type: "result",
		session_id: sessionId,
		is_error: isError,
		stop_reason: extra?.stopReason,
		usage: extra?.usage,
		context_tokens: extra?.contextTokens,
	};
}

export interface StreamJsonOutcome {
	exitCode: number;
	stopReason?: string;
	error?: string;
	usage?: TokenUsage;
	contextTokens?: number;
}

/** Consume an EngineEvent stream, writing exactly one NDJSON line per event and
 * exactly one terminal result line. Pure: the sink decides where lines go.
 *
 * When `deferResult` is set the terminal result line is NOT written; the caller
 * must emit it afterwards (e.g. after a post-stream verification pass) so the
 * result line can carry verdict data while the one-result guarantee holds. */
export async function emitStreamJson(
	events: AsyncGenerator<EngineEvent>,
	sessionId: string,
	write: (line: string) => void,
	opts?: {
		deferResult?: boolean;
		/** Called before every event line (e.g. flush buffered tool output so it
		 *  always lands before the tool's result). */
		beforeLine?: () => void;
		now?: () => number;
	},
): Promise<StreamJsonOutcome> {
	const deferResult = opts?.deferResult === true;
	const now = opts?.now ?? Date.now;
	const lastProgress = new Map<number, number>();
	for await (const ev of events) {
		const line = streamJsonEventLine(ev);
		if (line?.type === "tool_progress") {
			const t = now();
			const prev = lastProgress.get(line.index);
			if (prev !== undefined && t - prev < TOOL_PROGRESS_INTERVAL_MS) continue;
			lastProgress.set(line.index, t);
		} else if (ev.type === "tool_call") lastProgress.clear();
		if (line) {
			opts?.beforeLine?.();
			write(JSON.stringify(line));
		}
		if (ev.type === "done") {
			if (!deferResult) {
				write(
					JSON.stringify(
						streamJsonResultLine(sessionId, false, {
							stopReason: ev.stopReason,
							usage: ev.usage,
							contextTokens: ev.contextTokens,
						}),
					),
				);
			}
			return {
				exitCode: 0,
				stopReason: ev.stopReason,
				usage: ev.usage,
				contextTokens: ev.contextTokens,
			};
		}
		if (ev.type === "error") {
			if (!deferResult) {
				write(
					JSON.stringify(
						streamJsonResultLine(sessionId, true, {
							stopReason: ev.stopReason,
						}),
					),
				);
			}
			return {
				exitCode: 1,
				stopReason: ev.stopReason,
				error: ev.error ?? "unknown error",
			};
		}
	}
	// Generator exhaustion without done/error is an incomplete execution. Never
	// synthesize a successful terminal result from a missing canonical event.
	const error = "execution ended without a canonical terminal event";
	if (!deferResult) {
		write(JSON.stringify(streamJsonResultLine(sessionId, true, { stopReason: "incomplete" })));
	}
	return { exitCode: 1, error };
}

/** Live tool output for stream-json: chunks from a running tool's onPartial
 * sink are redacted, coalesced per call for TOOL_OUTPUT_INTERVAL_MS and
 * written as tool_output lines. `flushAll` runs before every other event line
 * so a call's output never lands after its tool_result. */
export function createToolOutputWriter(
	write: (line: string) => void,
	opts?: { intervalMs?: number },
): { push: (id: string, chunk: string) => void; flushAll: () => void } {
	const interval = opts?.intervalMs ?? TOOL_OUTPUT_INTERVAL_MS;
	const pending = new Map<string, string>();
	let timer: ReturnType<typeof setTimeout> | null = null;
	const flushAll = (): void => {
		if (timer) {
			clearTimeout(timer);
			timer = null;
		}
		for (const [id, chunk] of pending) {
			const line = streamJsonEventLine({ type: "tool_output", toolOutput: { toolCallId: id, chunk } });
			if (line) write(JSON.stringify(line));
		}
		pending.clear();
	};
	const push = (id: string, chunk: string): void => {
		if (!chunk) return;
		const next = (pending.get(id) ?? "") + chunk;
		pending.set(id, next.length > TOOL_OUTPUT_CHUNK_CAP * 2 ? next.slice(-TOOL_OUTPUT_CHUNK_CAP * 2) : next);
		if (!timer) {
			timer = setTimeout(flushAll, interval);
			(timer as { unref?: () => void }).unref?.();
		}
	};
	return { push, flushAll };
}

/** The deferred terminal line headless writes after post-run verification.
 * It must carry usage and context_tokens like the inline result line does:
 * hosts (the desktop's context meter) read them from here, and dropping them
 * left the meter stuck at 0%. */
export function streamJsonFinalLine(opts: {
	sessionId: string;
	isError: boolean;
	stopReason?: string;
	terminalState?: unknown;
	verification?: unknown;
	usage?: TokenUsage;
	contextTokens?: number;
}): Record<string, unknown> {
	return {
		type: "result",
		session_id: opts.sessionId,
		is_error: opts.isError,
		stop_reason: opts.stopReason ?? null,
		terminal_state: opts.terminalState,
		verification: opts.verification ?? null,
		usage: opts.usage ?? null,
		context_tokens: opts.contextTokens ?? null,
	};
}
