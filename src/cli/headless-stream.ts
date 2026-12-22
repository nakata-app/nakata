// Headless (-p / --print) EngineEvent consumer and output formatter.
//
// text       → write to stdout (raw streaming, no newline added)
// thinking   → stderr (model's internal reasoning, not product output)
// tool_call  → stderr one-liner: [tool] name(input_preview)
// tool_result→ stderr one-liner: [result] ok / error
// turn_done  → defer paragraph boundary until next text event
// done       → stderr flush + exit 0
// error      → stderr + exit 1

import type { EngineEvent } from "../agent/engine.ts";
import { formatCostBar } from "../cost-router/index.ts";
import type { TokenUsage } from "../types/core.ts";
import { extractJsonCandidates } from "../utils/extract-json.ts";
import { validateSchema } from "../utils/schema-validate.ts";
import { computeEvalMetrics } from "./eval-metrics.ts";
import { emitStreamJson } from "./stream-json.ts";

export function formatInputPreview(input: Record<string, unknown>): string {
	const s = JSON.stringify(input);
	return s.length > 120 ? s.slice(0, 117) + "..." : s;
}

export interface StreamJsonResult {
	subtype: "success" | "error";
	isError: boolean;
	result: string;
}

export interface StreamResult {
	exitCode: number;
	stopReason?: string;
	error?: string;
	usage?: TokenUsage;
	contextTokens?: number;
	jsonResult?: StreamJsonResult;
	/** Completed text answers of earlier turns when multiple turns produced text. */
	earlierResults?: string[];
}

export interface StreamEventsOptions {
	json: boolean;
	streamJson: boolean;
	sessionId: string;
	/** stream-json live tool output sink (flushed before each event line). */
	toolOutput?: { flushAll: () => void };
	jsonSchema?: Record<string, unknown> | null;
	providerType: string;
	model: string;
	/** Optional I/O overrides for deterministic unit testing. */
	io?: {
		stdout?: (text: string) => void;
		stderr?: (text: string) => void;
		env?: NodeJS.ProcessEnv;
	};
}

export async function streamEvents(
	events: AsyncGenerator<EngineEvent>,
	opts: StreamEventsOptions,
): Promise<StreamResult> {
	const writeStdout = opts.io?.stdout ?? ((text: string) => {
		process.stdout.write(text);
	});
	const writeStderr = opts.io?.stderr ?? ((text: string) => {
		process.stderr.write(text);
	});
	const env = opts.io?.env ?? process.env;

	// stream-json: emit every engine event as one NDJSON line on stdout, ending
	// with exactly one result line. Diagnostics stay on stderr; tool/thinking
	// narration is folded into the NDJSON lines instead of the text-mode stderr
	// log, so a consumer can rebuild the whole run from stdout alone. The result
	// line is deferred: post-stream verification (headless main) attaches its
	// verdict before the single terminal line is written.
	if (opts.streamJson) {
		const out = await emitStreamJson(
			events,
			opts.sessionId,
			(line) => writeStdout(`${line}\n`),
			{ deferResult: true, beforeLine: () => opts.toolOutput?.flushAll() },
		);
		opts.toolOutput?.flushAll();
		if (out.stopReason !== undefined) {
			writeStderr(`[done] stop_reason=${out.stopReason}\n`);
		}
		if (out.error !== undefined) {
			writeStderr(`[error] ${out.error}\n`);
		}
		return {
			exitCode: out.exitCode,
			stopReason: out.stopReason,
			error: out.error,
			usage: out.usage,
			contextTokens: out.contextTokens,
		};
	}

	// In json mode the assistant text is collected and emitted once at the end,
	// not streamed, stdout stays a single parseable object. Diagnostics
	// (thinking/tool) still go to stderr in both modes.
	let collected = "";
	let currentTurnText = "";
	const turnTexts: string[] = [];
	let wroteText = false;
	let pendingTurnBoundary = false;
	let textTail = "";
	const finalizeEarlierResults = (): string[] | undefined => {
		if (currentTurnText.length > 0) {
			turnTexts.push(currentTurnText);
			currentTurnText = "";
		}
		return turnTexts.length > 1 ? turnTexts.slice(0, -1) : undefined;
	};
	const buildResult = (
		subtype: "success" | "error",
		isError: boolean,
		result: string,
	): StreamJsonResult => ({ subtype, isError, result });

	// --json-schema: emit the schema-conformant value as `result` so a pipeline
	// can parse it directly. Extract the JSON from the (possibly chatty) final
	// message, validate it, and on any failure emit an error result carrying the
	// raw text so the caller can see what the model actually produced.
	const buildSchemaResult = (): StreamJsonResult => {
		const schema = opts.jsonSchema!;
		const candidates = extractJsonCandidates(collected);
		if (candidates.length === 0) {
			return buildResult(
				"error",
				true,
				`--json-schema: no JSON value found in the model output. Raw output:\n${collected}`,
			);
		}
		// Prefer the LAST candidate that satisfies the schema: the model often also
		// restates the schema itself (or an example), and only the real answer
		// validates. Fall back to the last candidate's error for a useful message.
		let lastErr = "no candidate validated";
		for (let k = candidates.length - 1; k >= 0; k--) {
			const err = validateSchema(candidates[k], schema);
			if (!err) {
				return buildResult("success", false, JSON.stringify(candidates[k]));
			}
			if (k === candidates.length - 1) lastErr = err;
		}
		return buildResult(
			"error",
			true,
			`--json-schema: output does not match the schema (${lastErr}). Got: ${JSON.stringify(candidates[candidates.length - 1])}`,
		);
	};

	// Coalesce streamed reasoning: a reasoning model emits thinking as many tiny
	// deltas, and one [thinking] line per delta spams the log. Buffer the deltas and
	// flush the whole reasoning phase as ONE block when the next non-thinking event
	// arrives (or the stream ends).
	let thinkingBuf = "";
	const THINKING_CAP = 1000;
	const flushThinking = (): void => {
		const t = thinkingBuf.trim();
		thinkingBuf = "";
		if (!t) return;
		const shown =
			t.length > THINKING_CAP
				? `${t.slice(0, THINKING_CAP)}…[+${t.length - THINKING_CAP} chars]`
				: t;
		writeStderr(`[thinking] ${shown}\n`);
	};

	// SVELKA_EVAL_METRICS=1: emit one machine-readable metrics line on stdout
	// at the end of the run (text mode only, so json/stream-json stdout stays
	// parseable). The evolution evaluator reads this line to score an arm
	// without parsing the human narration. Repeated-tool ratio = duplicate
	// tool calls (same name+input) / total calls, a cheap loop-detection
	// signal; userIntervention is always 0 in headless (no interactive prompt).
	const evalMetricsEnabled = env.SVELKA_EVAL_METRICS === "1";
	const toolCallKeys: string[] = [];
	const emitEvalMetrics = (usage: TokenUsage | undefined): void => {
		if (!evalMetricsEnabled || opts.json || opts.streamJson) return;
		const metrics = computeEvalMetrics(toolCallKeys, usage, {
			providerType: opts.providerType,
			model: opts.model,
		});
		writeStdout(`SVELKA_EVAL_METRICS=${JSON.stringify(metrics)}\n`);
	};

	for await (const ev of events) {
		// A non-thinking event ends the current reasoning phase: flush it first so the
		// reasoning block prints before the event it led to.
		if (ev.type !== "thinking") flushThinking();
		switch (ev.type) {
			case "text":
				if (ev.content) {
					const separator =
						pendingTurnBoundary && wroteText
							? textTail.endsWith("\n\n")
								? ""
								: textTail.endsWith("\n")
									? "\n"
									: "\n\n"
							: "";
					if (opts.json) {
						collected += separator + ev.content;
						currentTurnText += ev.content;
					} else {
						writeStdout(separator + ev.content.replace(/\*\*([^*]+)\*\*/g, "$1"));
					}
					textTail = (textTail + separator + ev.content).slice(-2);
					wroteText = true;
					pendingTurnBoundary = false;
				}
				break;

			case "thinking":
				// Model reasoning: accumulate; flushed as one block on the next event.
				if (ev.content) thinkingBuf += ev.content;
				break;

			case "activity":
				// Narrated interstitial (dual-channel): model's brief public text
				// preceding a tool action. Stderr so stdout stays parseable; the
				// narration is never part of the assistant answer text.
				if (ev.activity?.message) {
					const label = ev.activity.phase
						? `[activity:${ev.activity.phase}]`
						: "[activity]";
					writeStderr(`${label} ${ev.activity.message}\n`);
				}
				break;

			case "tool_call":
				if (ev.toolCall) {
					writeStderr(
						`[tool] ${ev.toolCall.name}(${formatInputPreview(ev.toolCall.input)})\n`,
					);
					if (evalMetricsEnabled) {
						toolCallKeys.push(
							`${ev.toolCall.name}:${JSON.stringify(ev.toolCall.input)}`,
						);
					}
				}
				break;

			case "tool_result":
				if (ev.toolResult) {
					const status = ev.toolResult.isError ? "error" : "ok";
					const preview = ev.toolResult.content
						.slice(0, 120)
						.replace(/\n/g, " ");
					writeStderr(`[result/${status}] ${preview}\n`);
				}
				break;

			case "turn_done":
				// Keep narration from separate model/tool turns from fusing into one
				// paragraph. Defer insertion until more text actually arrives so the
				// final result never gains trailing blank lines.
				if (wroteText) pendingTurnBoundary = true;
				if (opts.json && currentTurnText.length > 0) {
					turnTexts.push(currentTurnText);
					currentTurnText = "";
				}
				break;

			case "done": {
				writeStderr(
					`[done] stop_reason=${ev.stopReason ?? "end_turn"}\n`,
				);
				writeStderr(`[cost] ${formatCostBar()}\n`);
				// Ensure text-mode stdout ends on a newline if it didn't get one.
				if (!opts.json) writeStdout("\n");
				emitEvalMetrics(ev.usage);
				const earlierResults = opts.json ? finalizeEarlierResults() : undefined;
				return {
					exitCode: 0,
					stopReason: ev.stopReason,
					usage: ev.usage,
					contextTokens: ev.contextTokens,
					jsonResult: opts.json
						? opts.jsonSchema
							? buildSchemaResult()
							: buildResult("success", false, collected)
						: undefined,
					...(earlierResults ? { earlierResults } : {}),
				};
			}

			case "error":
				writeStderr(`[error] ${ev.error ?? "unknown error"}\n`);
				emitEvalMetrics(ev.usage);
				return {
					exitCode: 1,
					stopReason: ev.stopReason,
					error: ev.error ?? "unknown error",
					usage: ev.usage,
					jsonResult: opts.json
						? buildResult("error", true, ev.error ?? "unknown error")
						: undefined,
				};
		}
	}

	// A canonical terminal event is required. Exhaustion without done/error is
	// an incomplete execution, never an implicit success.
	flushThinking();
	const error = "execution ended without a canonical terminal event";
	writeStderr(`[error] ${error}\n`);
	return {
		exitCode: 1,
		error,
		jsonResult: opts.json
			? buildResult("error", true, error)
			: undefined,
	};
}
