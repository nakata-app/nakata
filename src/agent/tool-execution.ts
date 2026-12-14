import { awaitWithSignal } from "../utils/abortable.ts";
import type { ToolCall } from "../types/core.ts";
import { LocalToolOperationManager, type ToolOperationManager } from "./operation-runtime.ts";

export type ToolResult = { content: string; isError?: boolean; images?: import("../types/core.ts").ImageContent[] };

export type ToolExecutor = (call: ToolCall) => Promise<ToolResult>;

/** Outcome of the permission/hook GATE for a single tool call. */
export type GateOutcome =
	{ approved: true } | { approved: false; result: ToolResult };

/**
 * Two-phase tool runner. The GATE (PreToolUse hook + permission engine + the
 * interactive ask) is separated from EXECUTION so the engine can run the gate
 * strictly SERIALLY, interactive asks one at a time, mode-mutating tools in
 * order, while overlapping the EXECUTION of concurrency-safe tools within a
 * turn. Built by the query orchestrator; bare runAgent callers omit it and get
 * the legacy serial path (executeTool gates+executes atomically per call).
 */
export interface ToolRunner {
	/** Serial phase: decide permission for one call. NEVER runs the tool. */
	gate(call: ToolCall): Promise<GateOutcome>;
	/** Execution phase: run an already-gated-and-approved call (+ PostToolUse). */
	exec(call: ToolCall): Promise<ToolResult>;
	/** Whether a tool may overlap other concurrency-safe tools (pure reads). */
	isConcurrencySafe(toolName: string): boolean;
}


const CANCELLED_MESSAGE = "Tool cancelled before execution.";

function cancelledResult(reason?: string): ToolResult {
	return { content: reason ?? CANCELLED_MESSAGE, isError: true };
}

/**
 * The one serial gate path shared by the batch and the streaming executors.
 * A gate is never allowed to throw into the turn: a broken hook or permission
 * engine becomes a failed tool result, not a dead agent loop.
 */
async function gateCall(runner: ToolRunner, call: ToolCall, signal?: AbortSignal, skipReason?: string): Promise<GateOutcome> {
	if (skipReason || signal?.aborted) return { approved: false, result: cancelledResult(skipReason) };
	try {
		return await awaitWithSignal(() => runner.gate(call), signal);
	} catch (error) {
		return { approved: false, result: { content: error instanceof Error ? error.message : String(error), isError: true } };
	}
}

export interface StartedSafeToolBatch {
	operations: Array<{ index: number; operationId: string }>;
	immediate: Array<{ index: number; result: ToolResult }>;
}

/**
 * Gate and dispatch a batch only when every call is concurrency-safe. This is
 * the engine's async-turn primitive: it returns after dispatch instead of
 * waiting for execution, while permission prompts remain strictly serial.
 * Callers must fall back to executeTurnTools when this returns undefined.
 */
export async function startSafeToolBatch(
	calls: ToolCall[],
	options: { toolRunner?: ToolRunner; operationManager: ToolOperationManager; signal?: AbortSignal; skipReason?: string },
): Promise<StartedSafeToolBatch | undefined> {
	const runner = options.toolRunner;
	if (!runner || calls.length === 0 || calls.some(call => !concurrencySafe(runner, call.name))) return undefined;
	const operations: StartedSafeToolBatch["operations"] = [];
	const immediate: StartedSafeToolBatch["immediate"] = [];
	for (let index = 0; index < calls.length; index++) {
		const call = calls[index];
		const outcome = await gateCall(runner, call, options.signal, options.skipReason);
		if (!outcome.approved) { immediate.push({ index, result: capToolResult(outcome.result) }); continue; }
		if (options.signal?.aborted) {
			immediate.push({ index, result: cancelledResult() });
			continue;
		}
		const operation = options.operationManager.submit(call, () => runToolGuarded(runner.exec, call).then(capToolResult));
		operations.push({ index, operationId: operation.id });
	}
	return { operations, immediate };
}

/** Max tool executions in flight at once within a turn. */
const MAX_TOOL_CONCURRENCY = 10;
const MAX_TOOL_RESULT_CHARS = 400_000;
const TOOL_RESULT_TAIL_CHARS = 100_000;

/** Small deterministic identifier for model-visible observation metadata. */
function stableHash(value: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < value.length; i++) {
		hash ^= value.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0).toString(36);
}

/** Owns permission ordering, concurrency and bounded results for a tool turn.
 * Consumers receive completion order; index preserves the original call order. */
export async function* executeTurnTools(
	calls: ToolCall[],
	options: {
		executeTool: ToolExecutor;
		toolRunner?: ToolRunner;
		signal?: AbortSignal;
		steeringSignal?: AbortSignal;
		skipReason?: string;
		operationManager?: ToolOperationManager;
	},
): AsyncGenerator<{ index: number; result: ToolResult }> {
	const runner: ToolRunner = options.toolRunner ?? {
		gate: async () => ({ approved: true }),
		exec: options.executeTool,
		isConcurrencySafe: () => false,
	};
	for await (const { index, result } of executePendingCalls(
    calls,
    runner,
    options.signal,
    options.skipReason,
    options.operationManager ?? new LocalToolOperationManager(),
    options.steeringSignal,
  )) {
		yield { index, result: capToolResult(result) };
	}
}

/**
 * Backstop cap (~100k tokens) on a single tool result. Individual tools cap
 * their own output, but an MCP/skill tool, or a future tool with a capping
 * bug, could return a multi-MB blob that both blows the model context on the
 * next turn AND grows the session JSONL unbounded on disk.
 *
 * Preserve BOTH edges of oversized output: setup/context tends to be near the
 * beginning while failing assertions, exit summaries and stack traces are
 * commonly at the end. Head-only truncation kept the byte bound but discarded
 * exactly the terminal evidence the agent needs to decide its next action.
 */
function capToolResult(result: ToolResult): ToolResult {
	// Block raw binary/control-heavy output before model context/session persistence.
	const sample = result.content.slice(0, Math.min(result.content.length, 8192));
	let controls = 0;
	for (let i = 0; i < sample.length; i++) {
		const code = sample.charCodeAt(i);
		if (code === 0 || (code < 32 && code !== 9 && code !== 10 && code !== 13 && code !== 27)) controls++;
	}
	const binaryLike = sample.includes("\0") || (sample.length >= 64 && controls / sample.length > 0.02);
	if (binaryLike) return { content: "[binary tool output blocked: " + result.content.length + " characters; inspect with file/type metadata, strings, xxd/hexdump, or a bounded binary-aware reader instead of injecting raw bytes into model context]", isError: result.isError, images: result.images };
	if (result.content.length <= MAX_TOOL_RESULT_CHARS) return result;
	const headBudget = MAX_TOOL_RESULT_CHARS - TOOL_RESULT_TAIL_CHARS;
	let headEnd = result.content.lastIndexOf("\n", headBudget);
	if (headEnd <= 0) headEnd = headBudget;
	let tailStart = result.content.indexOf(
		"\n",
		Math.max(headEnd + 1, result.content.length - TOOL_RESULT_TAIL_CHARS),
	);
	if (tailStart < 0) tailStart = result.content.length - TOOL_RESULT_TAIL_CHARS;
	else tailStart += 1;
	if (tailStart <= headEnd) tailStart = Math.min(result.content.length, headEnd + 1);
	const head = result.content.slice(0, headEnd);
	const tail = result.content.slice(tailStart);
	const dropped = Math.max(0, tailStart - headEnd);
	const observationId = `obs_${stableHash(result.content)}`;
	const continuation =
		`<tool-observation id="${observationId}" complete="false" ` +
		`original_chars="${result.content.length}" returned_chars="${head.length + tail.length}" ` +
		`omitted_chars="${dropped}" recovery="narrow_or_persist" />`;
	return {
		content: `${head}\n\n${continuation}\n[tool result truncated: ${dropped} characters omitted from middle; the observation is incomplete. Narrow the query/read range or redirect the full output to a file before continuing.]\n\n${tail}`,
		isError: result.isError,
		images: result.images,
	};
}

/** Run `exec` for one call, folding any throw into an error result. */
async function runToolGuarded(
	exec: (call: ToolCall) => Promise<ToolResult>,
	call: ToolCall,
): Promise<ToolResult> {
	try {
		return await exec(call);
	} catch (err) {
		return {
			content: err instanceof Error ? err.message : String(err),
			isError: true,
		};
	}
}

/**
 * Concurrency classification is scheduling metadata, not execution authority.
 * If an embedder's classifier throws, fail closed to serial execution instead
 * of tearing down the entire agent turn before permission gating can run.
 */
function concurrencySafe(runner: ToolRunner, toolName: string): boolean {
	try {
		return runner.isConcurrencySafe(toolName);
	} catch {
		return false;
	}
}

/**
 * Execute a turn's tool calls through the two-phase runner, yielding results on
 * completion. The GATE is always run SERIALLY (so two interactive asks never
 * race, and a tool whose execution mutates permission-relevant global state -
 * e.g. ExitPlanMode, is visible to the next call's gate, exactly as the old
 * serial loop did). Only a maximal run of consecutive concurrency-safe calls
 * has its approved members EXECUTED concurrently (capped); every other call is
 * gated and executed fully serially before the next call.
 */
const STEERED_SKIP_MESSAGE =
	"Skipped remaining tool call in this turn so the agent can address the user's new queued message immediately.";

async function* executePendingCalls(
	calls: ToolCall[],
	runner: ToolRunner,
	signal?: AbortSignal,
	skipReason?: string,
	operationManager?: ToolOperationManager,
	steeringSignal?: AbortSignal,
): AsyncGenerator<{ index: number; result: ToolResult }> {
	const manager = operationManager ?? new LocalToolOperationManager();
	const pending = new Map<number, string>();
	let anyStarted = false;
	const shouldSkipForSteering = (): boolean => Boolean(anyStarted && steeringSignal?.aborted);
	const gate = (call: ToolCall): Promise<GateOutcome> =>
		shouldSkipForSteering()
			? Promise.resolve({ approved: false, result: cancelledResult(STEERED_SKIP_MESSAGE) })
			: gateCall(runner, call, signal, skipReason);
	const finishNext = async () => {
		for (;;) {
			const operation = await manager.waitForSettled();
			const entry = [...pending.entries()].find(([, operationId]) => operationId === operation.id);
			// The manager may outlive this batch. Ignore terminal events owned by a
			// different batch instead of misattributing their result.
			if (!entry) continue;
			const [index] = entry;
			pending.delete(index);
			return { index, result: operation.result ?? { content: "Tool operation settled without a result.", isError: true } };
		}
	};
	let i = 0;
	while (i < calls.length) {
		if (concurrencySafe(runner, calls[i].name)) {
			while (i < calls.length && concurrencySafe(runner, calls[i].name)) {
				if (pending.size >= MAX_TOOL_CONCURRENCY) yield await finishNext();
				const index = i++;
				const approval = gate(calls[index]).then(outcome => ({ kind: "gate" as const, outcome }));
				let outcome: GateOutcome;
				// One permission prompt at a time, without blocking already-running
				// siblings from publishing their results while that prompt is open.
				for (;;) {
					const event = await Promise.race([
						approval,
						...Array.from(
							pending.entries(),
							([pendingIndex, operationId]) => manager.wait(operationId).then(result => ({
								kind: "result" as const,
								item: { index: pendingIndex, result },
							})),
						),
					]);
					if (event.kind === "gate") { outcome = event.outcome; break; }
					pending.delete(event.item.index);
					yield event.item;
				}
				if (!outcome.approved) { yield { index, result: outcome.result }; continue; }
				if (signal?.aborted) {
					yield { index, result: cancelledResult() };
					continue;
				}
				if (shouldSkipForSteering()) {
					yield { index, result: cancelledResult(STEERED_SKIP_MESSAGE) };
					continue;
				}
				anyStarted = true;
				const operation = manager.submit(
					calls[index],
					() => runToolGuarded(runner.exec, calls[index]),
				);
				pending.set(index, operation.id);
			}
			while (pending.size) yield await finishNext();
		} else {
			const index = i++;
			if (shouldSkipForSteering()) {
				yield { index, result: cancelledResult(STEERED_SKIP_MESSAGE) };
				continue;
			}
			const outcome = await gate(calls[index]);
			let result: ToolResult;
			if (!outcome.approved) {
				result = outcome.result;
			} else if (signal?.aborted) {
				result = cancelledResult();
			} else if (shouldSkipForSteering()) {
				result = cancelledResult(STEERED_SKIP_MESSAGE);
			} else {
				anyStarted = true;
				const operation = manager.submit(
					calls[index],
					() => runToolGuarded(runner.exec, calls[index]),
				);
				result = await manager.wait(operation.id);
			}
			yield { index, result };
		}
	}
}
