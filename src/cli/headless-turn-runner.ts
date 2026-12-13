// Traced headless stream execution and guaranteed post-stream teardown
// extracted from src/cli/headless.ts.

import type { EngineEvent } from "../agent/engine.ts";
import type { HookManager } from "../hooks/manager.ts";
import { clearTurnAuthorityGate } from "../permission/mode.ts";
import type { ProviderType } from "../types/core.ts";
import type { PerfEventLike } from "../telemetry/perf-types.ts";
import { formatPerfReport } from "../telemetry/perf-format.ts";
import { PerfTrace } from "../telemetry/perf-trace.ts";
import { TurnLatencyTrace } from "../telemetry/turn-latency.ts";
import { formatTurnLatency } from "../telemetry/turn-latency-format.ts";
import type { ToolContext } from "../tools/types.ts";
import { type StreamResult, streamEvents } from "./headless-stream.ts";
import type { createStreamInput } from "./stream-input.ts";
import type { createToolOutputWriter } from "./stream-json.ts";

export interface RunHeadlessTracedStreamOptions {
	events: AsyncIterable<EngineEvent>;
	outputFormat: "text" | "json" | "stream-json";
	toolOutputWriter: ReturnType<typeof createToolOutputWriter> | null;
	sessionId: string;
	sessionPath: string;
	jsonSchema: Record<string, unknown> | null;
	providerType: ProviderType;
	model: string;
	ctx: Pick<ToolContext, "signal">;
	baseCtxSignal: AbortSignal | undefined;
	toolDeadlineTimer: ReturnType<typeof setTimeout> | null;
	streamInput: Pick<ReturnType<typeof createStreamInput>, "setRunning" | "steering"> | null;
	trackedBackgroundTasks: ReadonlySet<Promise<unknown>>;
	hooks: Pick<HookManager, "hasAnyHooks" | "run">;
	backgroundSettleTimeoutMs?: number;
	writeStderr?: (chunk: string) => void;
	streamFn?: typeof streamEvents;
	clearAuthorityGate?: () => void;
}

export interface RunHeadlessTracedStreamResult {
	exitCode: number;
	streamResult: StreamResult;
	currentRunTurns: number;
}

/**
 * Drain an engine event stream through PerfTrace + TurnLatencyTrace +
 * streamEvents, and run guaranteed finally teardown (deadline timer, signal
 * restore, turn-authority disarm, bounded background task settle, SessionEnd
 * hook, and perf/latency reports).
 */
export async function runHeadlessTracedStream(
	opts: RunHeadlessTracedStreamOptions,
): Promise<RunHeadlessTracedStreamResult> {
	const writeStderr = opts.writeStderr ?? ((chunk: string) => process.stderr.write(chunk));
	const runStream = opts.streamFn ?? streamEvents;
	const clearGate = opts.clearAuthorityGate ?? clearTurnAuthorityGate;

	// Surface the session path up-front so it is known even if the run errors out.
	writeStderr(`[session] ${opts.sessionPath}\n`);
	let exitCode = 0;
	let streamResult: StreamResult;

	const perf = new PerfTrace();
	const turnLatency = new TurnLatencyTrace();
	if (turnLatency.enabled) turnLatency.start();
	const baseTraced = perf.wrap(opts.events);
	let currentRunTurns = 0;
	const tracedEvents = (async function* () {
		for await (const ev of baseTraced) {
			if (ev.type === "turn_started") currentRunTurns++;
			turnLatency.observe(ev as unknown as PerfEventLike);
			yield ev;
		}
	})();

	try {
		streamResult = await runStream(tracedEvents, {
			json: opts.outputFormat === "json",
			streamJson: opts.outputFormat === "stream-json",
			toolOutput: opts.toolOutputWriter ?? undefined,
			sessionId: opts.sessionId,
			jsonSchema: opts.jsonSchema,
			providerType: opts.providerType,
			model: opts.model,
		});
		exitCode = streamResult.exitCode;
	} catch (err) {
		// A synchronous throw out of the stream (e.g. a persistence error mid-run)
		// must NOT skip SessionEnd; catch it here and fall through to the finally.
		const msg = err instanceof Error ? err.message : String(err);
		writeStderr(`[error] ${msg}\n`);
		exitCode = 1;
		streamResult = {
			exitCode,
			error: msg,
			jsonResult:
				opts.outputFormat === "json"
					? { subtype: "error", isError: true, result: msg }
					: undefined,
		};
	} finally {
		if (opts.toolDeadlineTimer !== null) clearTimeout(opts.toolDeadlineTimer);
		opts.ctx.signal = opts.baseCtxSignal;
		opts.streamInput?.setRunning(false);
		opts.streamInput?.steering.acknowledge();
		clearGate();

		// Give detached memory persistence a bounded chance to settle before exit.
		if (opts.trackedBackgroundTasks.size > 0) {
			let timeout: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([
					Promise.allSettled([...opts.trackedBackgroundTasks]),
					new Promise<void>((resolve) => {
						timeout = setTimeout(resolve, opts.backgroundSettleTimeoutMs ?? 35_000);
					}),
				]);
			} finally {
				if (timeout !== undefined) clearTimeout(timeout);
			}
		}

		// SessionEnd is best-effort cleanup on every non-stream exit path.
		if (opts.hooks.hasAnyHooks && !opts.streamInput) {
			try {
				await opts.hooks.run("SessionEnd", {
					reason: exitCode === 0 ? "done" : "error",
				});
			} catch {
				/* never let a SessionEnd failure mask the real exit code */
			}
		}

		if (perf.enabled) {
			writeStderr(`\n${formatPerfReport(perf.report(), perf.phases())}\n`);
			writeStderr(`\n${formatTurnLatency(turnLatency.all())}\n`);
		}
	}

	return { exitCode, streamResult, currentRunTurns };
}
