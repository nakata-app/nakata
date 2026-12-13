// One worker-stream consumer for every director dispatcher (Zeus, Nest, Fleet,
// Workflow agents). They all drove the same hand-written loop: accumulate text,
// forward thinking/tool activity to the TUI, sum per-worker token usage from the
// terminal `done` event, and remember a provider error. Keeping it in one place
// means a fan-out of N workers cannot drift in how it meters or relays output.

import type { EngineEvent } from "../agent/engine.ts";

export interface ZeusProgressEvent {
	phase: "start" | "running" | "done" | "error";
	index: number;
	total: number;
	workerType: string;
	task: string;
	summary?: string;
	confidence?: number | null;
	activity?: string;
	/** Epoch ms when the worker started; set on "start" and "done" for elapsed. */
	startedAt?: number;
	/** Cumulative input/output tokens the worker spent; set on "done". */
	tokens?: { input: number; output: number };
	/** Streamed model-output fragment since the last emit. */
	textDelta?: string;
	/** Which dispatcher this worker belongs to. Tagged at the TUI wiring layer;
	 * each source gets its OWN FleetView card (concurrent Zeus + Agent batches
	 * can no longer collide on worker index) and the card header shows it. */
	source?: "zeus" | "mcp-zeus" | "nest" | "fleet" | "agent" | "workflow";
	/** First-class SwarmSession id owning this worker, when tracked. */
	sessionId?: string;
}

export interface WorkerStreamOptions {
	workerType: string;
	/** Task label attached to every progress event; "" keeps the card header clean. */
	task: string;
	index?: number;
	total?: number;
	/** Parent/worker signal. Progress is muted while aborted; text still accumulates. */
	signal?: AbortSignal;
	/** Coalescing window for streamed text/thinking. 0 = emit every chunk. */
	deltaWindowMs?: number;
	/** Stop consuming as soon as the provider reports an error. */
	stopOnError?: boolean;
	/** Yield to the event loop after every event so parallel fans stay responsive. */
	yieldToEventLoop?: boolean;
	onProgress?: (event: ZeusProgressEvent) => void;
	/** Activity line for a tool call (e.g. formatToolActivity). */
	activityFor?: (toolName: string, input: Record<string, unknown>) => string;
	/** Runs before the event is handled (idle-timer rearm, heartbeat bookkeeping). */
	onEvent?: (event: EngineEvent) => void;
	/** Runs once when a provider error is seen, before consumption stops. */
	onError?: (message: string | undefined) => void;
}

export interface WorkerStreamResult {
	text: string;
	usage: { input: number; output: number };
	errored: boolean;
	errorMsg: string | undefined;
}

export async function consumeWorkerStream(
	events: AsyncIterable<EngineEvent>,
	options: WorkerStreamOptions,
): Promise<WorkerStreamResult> {
	const {
		workerType, task, index = 0, total = 1, signal,
		deltaWindowMs = 200, stopOnError = false, yieldToEventLoop = false,
		onProgress, activityFor, onEvent, onError,
	} = options;
	let text = "";
	let usage = { input: 0, output: 0 };
	let errored = false;
	let errorMsg: string | undefined;
	// Streamed-output relay for the TUI focus view: coalesce text chunks and
	// emit at most one textDelta per window per worker.
	let pendingDelta = "";
	let lastDeltaEmit = 0;
	const emitDelta = (): void => {
		if (!pendingDelta || signal?.aborted) return;
		const now = Date.now();
		if (deltaWindowMs > 0 && now - lastDeltaEmit < deltaWindowMs) return;
		onProgress?.({ phase: "running", index, total, workerType, task, textDelta: pendingDelta });
		pendingDelta = "";
		lastDeltaEmit = now;
	};
	for await (const event of events) {
		onEvent?.(event);
		const aborted = signal?.aborted === true;
		if (event.type === "text" && event.content) {
			// Text accumulates even after abort: the query layer's error path
			// flushes guard-held text last, and that tail is exactly what partial
			// salvage needs.
			text += event.content;
			if (!aborted) {
				pendingDelta += event.content;
				emitDelta();
			}
		} else if (event.type === "thinking" && event.content && !aborted) {
			// Reasoning fragments stream into the same output tail so the
			// focused worker shows live thinking between tool calls.
			pendingDelta += event.content;
			emitDelta();
		} else if (event.type === "tool_call" && event.toolCall && !aborted) {
			onProgress?.({
				phase: "running", index, total, workerType, task,
				activity: activityFor?.(event.toolCall.name, event.toolCall.input as Record<string, unknown>),
			});
		}
		if (event.type === "done" && event.usage) {
			usage = { input: event.usage.input, output: event.usage.output };
		}
		if (event.type === "error") {
			errored = true;
			errorMsg = event.error;
			onError?.(event.error);
			if (stopOnError) break;
		}
		if (yieldToEventLoop && !aborted) await new Promise<void>((resolve) => setTimeout(resolve, 0));
	}
	return { text, usage, errored, errorMsg };
}

/** Tool call → one-line activity label for the TUI worker card. */
export function formatToolActivity(
	toolName: string,
	input: Record<string, unknown>,
): string {
	if (toolName === "Read") {
		const fp = String(input.filePath ?? "");
		return fp ? `reading ${fp}` : "reading file";
	}
	if (toolName === "Grep") {
		const p = String(input.pattern ?? "");
		const s = p.length > 50 ? `${p.slice(0, 50)}...` : p;
		return s ? `grepping ${s}` : "searching code";
	}
	if (toolName === "Glob") {
		return `globbing ${String(input.pattern ?? "")}`;
	}
	if (toolName === "Bash") return "running command";
	if (toolName === "WebSearch") {
		const q = String(input.query ?? "");
		const s = q.length > 50 ? `${q.slice(0, 50)}...` : q;
		return s ? `searching ${s}` : "searching web";
	}
	if (toolName === "WebFetch") {
		return `fetching ${String(input.url ?? "").slice(0, 60)}`;
	}
	return `using ${toolName}`;
}
