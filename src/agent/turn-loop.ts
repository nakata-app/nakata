// Turn-scoped helpers for the agent engine loop (runAgent in engine.ts).

import { backgroundWait } from "../tools/background-wait.ts";
import type { ToolCall } from "../types/core.ts";
import type { RunAgentOptions } from "./engine.ts";
import type { EngineEvent } from "./engine-events.ts";
import type { ToolOperationManager } from "./operation-runtime.ts";
import { executeTurnTools, startSafeToolBatch, type ToolResult } from "./tool-execution.ts";
import type { TurnGuardState } from "./turn-guard.ts";

const UI_YIELD_BUDGET_MS = 8;
const lastUiYieldByGuard = new WeakMap<TurnGuardState, number>();

export function yieldToUi(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

export function maybeYieldToUi(
	guard: TurnGuardState | undefined,
): Promise<void> | undefined {
	const now = performance.now();
	if (!guard) return yieldToUi();
	const prev = lastUiYieldByGuard.get(guard);
	if (prev === undefined) {
		lastUiYieldByGuard.set(guard, now);
		return undefined;
	}
	if (now - prev < UI_YIELD_BUDGET_MS) return undefined;
	lastUiYieldByGuard.set(guard, now);
	return yieldToUi();
}

/**
 * Pull queued steering messages for this run, trimmed and non-empty. A drain
 * source that throws is swallowed (steering is best-effort; a bad callback must
 * never crash the agent loop). Returns [] when no source or nothing queued.
 */
export function drainSteer(opts: RunAgentOptions): string[] {
	if (!opts.drainPendingUserMessages) return [];
	let raw: string[];
	try {
		raw = opts.drainPendingUserMessages();
	} catch {
		return [];
	} finally {
		opts.steering?.acknowledge();
	}
	return raw.flatMap((s) => {
		const trimmed = s.trim();
		return trimmed ? [trimmed] : [];
	});
}

export function drainSystem(opts: RunAgentOptions): string[] {
	if (!opts.drainPendingSystemMessages) return [];
	try {
		return opts.drainPendingSystemMessages().map((message) => message.trim()).filter(Boolean);
	} catch {
		return [];
	}
}

/** What the tool half of a turn reads from runAgent. Values are taken at call
 *  time; the detached-batch handoff it may record lives on `guard`. */
export interface ToolTurnInput {
	pendingCalls: ToolCall[];
	opts: RunAgentOptions;
	operationManager: ToolOperationManager;
	/** Set when this turn's calls must be skipped instead of run. */
	skipToolReason: string | undefined;
	/** Grace (ms) a single safe call gets before it is detached. */
	resolveGraceMs: () => number;
	/** Feeds one observed tool latency into the grace estimate. */
	noteToolSampleMs: (ms: number) => void;
	guard: TurnGuardState;
}

export async function* executeToolTurn(input: ToolTurnInput): AsyncGenerator<EngineEvent, ToolResult[] | "continue"> {
	const { pendingCalls, opts, operationManager, skipToolReason, resolveGraceMs, noteToolSampleMs, guard } = input;
	if (pendingCalls.length > 0) yield { type: "assistant_committed" };
	const turnResults = new Array<ToolResult>(pendingCalls.length);
	// Detach a single safe call first. Multi-call groups keep the streaming
	// scheduler below so a fast sibling stays visible while another is slow.
	// Detaching a whole multi batch would hide fast results until the slow
	// one settles, which regresses streaming visibility. Mixed deny batches
	// are consumed directly to avoid gating twice.
	// Never speculate on a pending status check. Its result determines whether
	// another model request is useful and must reach the stall guards first.
	const singlePoll = pendingCalls.length === 1 && pendingCalls[0].name === "BashOutput";
	const previous = guard.lastBackgroundSnapshot;
	guard.lastBackgroundSnapshot = undefined;
	const runner = opts.toolRunner;
	const scoped = (exec: RunAgentOptions["executeTool"]) => (call: ToolCall) => {
		if (call.name !== "BashOutput") return exec(call);
		return backgroundWait.run({
			signal: opts.signal,
			steering: opts.steering?.signal(),
			previous: singlePoll ? previous : undefined,
			remember: singlePoll ? snapshot => { guard.lastBackgroundSnapshot = snapshot; } : undefined,
		}, () => exec(call));
	};
	const startedSafe = pendingCalls.length === 1 && !singlePoll ? await startSafeToolBatch(pendingCalls, {
		toolRunner: opts.toolRunner, operationManager, signal: opts.signal, skipReason: skipToolReason,
	}) : undefined;
	if (startedSafe && startedSafe.immediate.length === 0 && startedSafe.operations.length === pendingCalls.length && pendingCalls.length === 1) {
		const batchStart = Date.now();
		const graceMs = resolveGraceMs();
		if (startedSafe.operations.length > 0) {
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([
					Promise.all(startedSafe.operations.map(op => operationManager.wait(op.operationId))),
					new Promise<void>(resolve => { timer = setTimeout(resolve, graceMs); }),
				]);
			} finally {
				clearTimeout(timer);
			}
		}
		const allSettled = startedSafe.operations.every(op => {
			const status = operationManager.get(op.operationId)?.status;
			return status === "completed" || status === "failed" || status === "canceled";
		});
		if (!allSettled && !opts.steering?.signal().aborted) {
			guard.asyncPending = { calls: pendingCalls, operations: startedSafe.operations, startedAt: batchStart };
			// Seal/persist the assistant tool-call turn before speculative model
			// output starts. Its real result is appended when the operation settles.
			yield { type: "turn_done" };
			return "continue";
		}
		noteToolSampleMs(Date.now() - batchStart);
		// Settled within the grace: yield like the other branches, or hosts
		// (desktop ledger, TUI row, stream-json) never see the result land.
		for (const op of startedSafe.operations) {
			const result = await operationManager.wait(op.operationId);
			turnResults[op.index] = result;
			const call = pendingCalls[op.index];
			yield {
				type: "tool_result",
				toolResult: { toolCallId: call.id, content: result.content, isError: result.isError, images: result.images },
			};
			const tick = maybeYieldToUi(guard);
			if (tick) await tick;
		}
	} else if (startedSafe && startedSafe.immediate.length > 0 && startedSafe.operations.length + startedSafe.immediate.length === pendingCalls.length) {
		// Denied at the gate: consume directly instead of falling back to
		// executeTurnTools, which would run the gate a second time and
		// prompt twice. No speculation.
		for (const item of startedSafe.immediate) {
			turnResults[item.index] = item.result;
			const call = pendingCalls[item.index];
			yield {
				type: "tool_result",
				toolResult: { toolCallId: call.id, content: item.result.content, isError: item.result.isError, images: item.result.images },
			};
			const tick = maybeYieldToUi(guard);
			if (tick) await tick;
		}
		for (const op of startedSafe.operations) {
			const result = await operationManager.wait(op.operationId);
			turnResults[op.index] = result;
			const call = pendingCalls[op.index];
			yield {
				type: "tool_result",
				toolResult: { toolCallId: call.id, content: result.content, isError: result.isError, images: result.images },
			};
			const tick = maybeYieldToUi(guard);
			if (tick) await tick;
		}
	} else for await (const { index: k, result } of executeTurnTools(pendingCalls, {
		executeTool: scoped(opts.executeTool),
		toolRunner: runner && {
			gate: call => runner.gate(call),
			isConcurrencySafe: name => runner.isConcurrencySafe(name),
			exec: scoped(call => runner.exec(call)),
		},
		signal: opts.signal,
		steeringSignal: opts.steering?.signal(),
		skipReason: skipToolReason,
		operationManager,
	})) {
		const call = pendingCalls[k];
		turnResults[k] = result;
		yield {
			type: "tool_result",
			toolResult: {
				toolCallId: call.id,
				content: result.content,
				isError: result.isError,
				images: result.images,
			},
		};
		const tick = maybeYieldToUi(guard);
		if (tick) await tick;
	}
	return turnResults;
}
