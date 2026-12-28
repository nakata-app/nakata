// Terminal half of an agent turn, extracted from runAgent (engine.ts). The
// provider returned NO tool calls, so this decides whether that stop is a real
// completion, a continuation, a recovery pass, or a fail-closed termination.
//
// Contract: runAgent calls finalizeTurn() only when the turn has no tool calls.
// It yields every EngineEvent the branch yields and returns whether the turn
// loop must `continue` or `return`.

import type { AttemptResult, ExecutionTransition } from "../act/execution.ts";
import { assertsContinuation } from "../evolution/observer.ts";
import { smallFastModel } from "../provider/index.ts";
import type { ConversationMessage, TokenUsage } from "../types/core.ts";
import { classifyAttemptResult } from "./completion-decision.ts";
import type { RunAgentOptions } from "./engine.ts";
import type { EngineEvent } from "./engine-events.ts";
import type { LifecycleEvent, ProviderAttemptMetadata } from "./lifecycle.ts";
import { detectReasoningLoop } from "./reasoning-loop.ts";
import { STEER_CONTINUE, STEER_MISSING_ANSWER } from "./steer-policy.ts";
import { MAX_BUDGET_ESCALATIONS, MAX_ESCALATED_OUTPUT_TOKENS, type TurnGuardState } from "./turn-guard.ts";
import { drainSteer, drainSystem } from "./turn-loop.ts";
import { crossModelVerifier, runVerification } from "./verification.ts";

const FORCE_FINAL_ANSWER_PROMPT =
	"[system] Recovery pass: no tools are available in this turn. The tool results already in this conversation are authoritative evidence; do not ask to run anything else. " +
	"Give the user a short final answer now, in their language, based on that evidence. If genuinely nothing conclusive can be said, reply with exactly one sentence stating what is blocking completion.";

/** Repeats of the same continuation sentence that prove the agent is stuck. */
const CONTINUATION_LOOP_REPEATS = 3;

/**
 * Stable identity for progress-only prose. Execution-specific counters,
 * latency, timestamps and discourse fillers must not reset the no-tool loop
 * budget. Keep <num> as a single token for the exact-signature comparison.
 */
export function normalizeContinuationSignature(text: string): string {
	let normalized = text.normalize("NFKC")
		.toLocaleLowerCase("tr-TR")
		.replace(/i\u0307/g, "i")
		.replace(/ı/g, "i")
		.normalize("NFD")
		.replace(/[\u0300-\u036f]/g, "")
		.replace(/\b\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:z|[+-]\d{2}:?\d{2})?\b/g, " <num> ")
		.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, " <num> ")
		.replace(/\b\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?\b/g, " <num> ")
		.replace(/\b\d+(?:[.,]\d+)?\s*(?:milliseconds?|ms|seconds?|secs?|minutes?|mins?|hours?|hrs?|sec|min|hr|s|m|h)\b/g, " <num> ")
		.replace(/#?\d+(?:[.,]\d+)?\.?/g, " <num> ")
		.replace(/[^\p{L}\p{N}<>\s]/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
	const prefix = /^(?:now|next|then|first|ok|okay|alright|sure|let me|i ll|i will|i am going to|i m going to|simdi|sonra|ardindan|peki|tamam|hemen)\s+/;
	while (prefix.test(normalized)) normalized = normalized.replace(prefix, "");
	return normalized.replace(/\s+(?:now|simdi)$/, "").trim();
}

/** Token overlap recognizes small paraphrases, while requiring real content. */
export function areContinuationTextsEquivalent(a: string, b: string): boolean {
	const left = normalizeContinuationSignature(a);
	const right = normalizeContinuationSignature(b);
	if (left === right) return true;
	const tokens = (value: string): Set<string> =>
		new Set(value.split(" ").filter((token) => token.length >= 3 && token !== "<num>"));
	const aTokens = tokens(left);
	const bTokens = tokens(right);
	if (aTokens.size < 2 || bTokens.size < 2) return false;
	const intersection = [...aTokens].filter((token) => bTokens.has(token)).length;
	return intersection / (aTokens.size + bTokens.size - intersection) >= 0.72;
}

export type EmitLifecycle = (
	state: LifecycleEvent["state"],
	options?: {
		terminal?: boolean;
		status?: LifecycleEvent["status"];
		reason?: string;
		attempt?: ProviderAttemptMetadata;
	},
) => EngineEvent;

/** What the finalize half reads from runAgent. Values are taken at call time;
 *  everything it changes across turns lives on `guard`. */
export interface FinalizeTurnInput {
	opts: RunAgentOptions;
	messages: ConversationMessage[];
	/** Wall-clock run deadline (epoch ms), null when unbounded. */
	deadline: number | null;
	totalUsage: TokenUsage;
	/** Input tokens of the most recent provider call (current context size). */
	lastInput: number;
	guard: TurnGuardState;
	/** Run-start limit from SVELKA_EMPTY_STOP_PROVIDER_RECOVERY_ATTEMPTS. */
	MAX_EMPTY_STOP_PROVIDER_RECOVERIES: number;
	effectiveEmptyLimit: number;
	deferredSteering: ConversationMessage[] | undefined;
	/** Unified steering budget: queues one corrective message if budget remains. */
	trySteer: (text: string) => boolean;
	emitLifecycle: EmitLifecycle;
	attemptMetadata: ProviderAttemptMetadata;
	assistantText: string;
	endTurn: boolean | undefined;
	truncatedByBudget: boolean | undefined;
	postToolThinking: string;
	thinkingCapped: boolean;
	stopReason: string | undefined;
}

export async function* finalizeTurn(input: FinalizeTurnInput): AsyncGenerator<EngineEvent, "continue" | "return"> {
	const {
		opts, messages, deadline, totalUsage, lastInput, guard, MAX_EMPTY_STOP_PROVIDER_RECOVERIES, effectiveEmptyLimit,
		deferredSteering, trySteer, emitLifecycle, attemptMetadata, assistantText, endTurn, truncatedByBudget,
		postToolThinking, thinkingCapped, stopReason,
	} = input;
	yield emitLifecycle("finalizing", { attempt: attemptMetadata });
	const steered = drainSteer(opts);
	const systemNotices = drainSystem(opts);
	// Detached background work must never hold finalization open. Completion notices stay buffered
	// for the next safe boundary; only an explicit Join/Status call may wait for workers.
	if (steered.length > 0 || systemNotices.length > 0) {
		// Close and persist the assistant response before folding a newly queued
		// user message into the next sampling pass. Without this boundary the
		// query layer concatenates both assistant responses into one transcript row.
		yield { type: "turn_done" };
		for (const m of steered) {
			messages.push({ type: "user", content: m });
			yield { type: "steered", content: m };
		}
		for (const m of systemNotices) {
			const notice: ConversationMessage = { type: "system", content: m };
			messages.push(notice);
			yield { type: "context_message", contextMessage: notice };
		}
		// Same rationale as the turn-start drain: a fresh user message
		// is forward progress, not part of a stuck repeat.
		guard.identicalTurnStreak = 0;
		guard.lastTurnSignature = "";
		return "continue";
	}
	// Semantic continuation: a completed provider response is
	// not necessarily the end of the task turn. `endTurn=false` explicitly
	// requests another sampling pass with the assistant output retained in
	// history. This path does not consume heuristic steering budget.
	if (endTurn === false) {
		const text = assistantText.trim();
		const signature = text || "<empty-provider-follow-up>";
		guard.continuationTexts.push(signature);
		const repeats = guard.continuationTexts.filter(
			(t) => areContinuationTextsEquivalent(t, signature),
		).length;
		if (repeats >= CONTINUATION_LOOP_REPEATS) {
			yield {
				type: "error",
				error: `provider continuation loop detected: the same ${text ? "assistant output" : "empty follow-up"} repeated ${repeats} times with endTurn=false.`,
				usage: totalUsage,
				messages: [...messages],
			};
			return "return";
		}
		guard.identicalTurnStreak = 0;
		guard.lastTurnSignature = "";
		// Close this assistant sampling item before the next internal pass so
		// persistence/UI do not merge two model responses into one message.
		yield { type: "turn_done" };
		return "continue";
	}

	if (assistantText.trim() === "") {
		// The attempt was cut off by the output-token budget with nothing
		// usable: reasoning ate the whole allowance. Growing the budget is
		// the only retry that can succeed here; an identical re-send cannot.
		if (truncatedByBudget && guard.budgetEscalations < MAX_BUDGET_ESCALATIONS) {
			guard.budgetEscalations++;
			guard.maxTokensForAttempt = Math.min(guard.maxTokensForAttempt * 2, MAX_ESCALATED_OUTPUT_TOKENS);
			guard.identicalTurnStreak = 0;
			guard.lastTurnSignature = "";
			return "continue";
		}
		// A missing user-visible answer is a completion invariant, not a
		// heuristic steering hint. Give it its own bounded recovery budget so
		// earlier silent/reasoning nudges cannot consume the only chance to
		// produce a final answer. Never promote reasoning to final text.
		if (guard.emptyPostToolNudges < effectiveEmptyLimit) {
			guard.emptyPostToolNudges++;
			const steerMsg: ConversationMessage = { type: "user", content: STEER_MISSING_ANSWER };
			if (deferredSteering) {
				deferredSteering.push(steerMsg);
			} else {
				messages.push(steerMsg);
				yield { type: "turn_done" };
				yield { type: "context_message", contextMessage: steerMsg };
			}
			guard.identicalTurnStreak = 0;
			guard.lastTurnSignature = "";
			return "continue";
		}
		// Heuristic budget spent and still empty. One last attempt: strip
		// every tool out so the model cannot defer into another call and
		// has nothing left to do but answer. Tried once per run; if this
		// attempt is also empty, fall through to the fail-closed error
		// below instead of retrying again.
		if (!guard.forceToolFreeAttemptUsed) {
			guard.forceToolFreeAttemptUsed = true;
			guard.forceToolFreeNextAttempt = true;
			const forceMsg: ConversationMessage = { type: "system", content: FORCE_FINAL_ANSWER_PROMPT };
			messages.push(forceMsg);
			yield { type: "turn_done" };
			yield { type: "context_message", contextMessage: forceMsg };
			guard.identicalTurnStreak = 0;
			guard.lastTurnSignature = "";
			return "continue";
		}
		const withinRunDeadline = deadline === null || Date.now() < deadline;
		if (
			guard.emptyStopProviderRecoveries < MAX_EMPTY_STOP_PROVIDER_RECOVERIES &&
			!opts.signal?.aborted &&
			withinRunDeadline
		) {
			guard.emptyStopProviderRecoveries++;
			guard.forceToolFreeNextAttempt = true;
			guard.identicalTurnStreak = 0;
			guard.lastTurnSignature = "";
			yield emitLifecycle("recovering", {
				reason: "provider_empty_stop",
				attempt: attemptMetadata,
			});
			yield { type: "turn_done" };
			return "continue";
		}
		// Reasoning already streamed during the attempt. Re-emitting it
		// here duplicates the body when recovery is exhausted.
	}
	// Stop-hook fallback for wires without semantic endTurn. Budget capped,
	// but never disabled by model tier: strength is not a completion signal.
	if (
		assistantText.trim() !== "" &&
		assertsContinuation(assistantText)
	) {
		const text = assistantText.trim();
		guard.continuationTexts.push(text);
		const repeats = guard.continuationTexts.filter(
			(t) => areContinuationTextsEquivalent(t, text),
		).length;
		if (repeats >= CONTINUATION_LOOP_REPEATS) {
			yield {
				type: "error",
				error: `continuation loop detected: the model announced "${text}" ${repeats} times without calling any tool. The agent is stuck. Use Esc to interrupt, or change your prompt.`,
				usage: totalUsage,
				messages: [...messages],
			};
			return "return";
		}
		// Progress prose is not task completion, but it must not own the TUI turn
		// forever either. Reuse the bounded steering budget: after it is spent,
		// close this sampling run naturally so queued user input can start a
		// fresh turn immediately. Persisted task/session state keeps the work resumable.
		const preSteerLen = messages.length;
		if (trySteer(STEER_CONTINUE)) {
			yield { type: "turn_done" };
			for (const m of messages.slice(preSteerLen)) {
				yield { type: "context_message", contextMessage: m };
			}
			guard.identicalTurnStreak = 0;
			guard.lastTurnSignature = "";
			return "continue";
		}
	}
	// Reasoning-loop guard, shares the unified budget.
	if (!guard.reasoningLoopWarned && postToolThinking.trim() !== "") {
		const loop = detectReasoningLoop(postToolThinking);
		if (loop) {
			guard.reasoningLoopWarned = true;
			const preLoopSteerLen = messages.length;
			if (!trySteer(STEER_CONTINUE)) {
				// Budget spent: continue without another push.
			} else {
				yield { type: "turn_done" };
				for (const m of messages.slice(preLoopSteerLen)) {
					yield { type: "context_message", contextMessage: m };
				}
				guard.identicalTurnStreak = 0;
				guard.lastTurnSignature = "";
				return "continue";
			}
		}
	}

	// Once model/tool/pending-input follow-up is exhausted,
	// a Stop hook gets the last word before the task turn closes. A block
	// only re-drives sampling when it supplies corrective context; a bare
	// block is ignored rather than creating an unproductive infinite loop.
	if (opts.stopHook) {
		const outcome = await opts.stopHook({
			stopHookActive: guard.stopHookActive,
			lastAgentMessage: assistantText.trim() || undefined,
		});
		const continuationPrompt = [outcome.reason, outcome.additionalContext]
			.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
			.join("\n")
			.trim();
		if (outcome.blocked && continuationPrompt) {
			const normalized = normalizeContinuationSignature(continuationPrompt);
			if (areContinuationTextsEquivalent(continuationPrompt, guard.lastStopHookPrompt)) guard.repeatedStopHookBlocks++;
			else { guard.lastStopHookPrompt = normalized; guard.repeatedStopHookBlocks = 1; }
			if (guard.repeatedStopHookBlocks >= CONTINUATION_LOOP_REPEATS) {
				yield { type: "error", error: "stop hook repeatedly blocked completion without new corrective context", usage: totalUsage, messages: [...messages] };
				return "return";
			}
			const hookMsg: ConversationMessage = { type: "system", content: continuationPrompt };
			messages.push(hookMsg);
			guard.stopHookActive = true;
			guard.identicalTurnStreak = 0;
			guard.lastTurnSignature = "";
			yield { type: "turn_done" };
			yield { type: "context_message", contextMessage: hookMsg };
			return "continue";
		}
		guard.stopHookActive = false;
		guard.lastStopHookPrompt = "";
		guard.repeatedStopHookBlocks = 0;
	}
	// Hard completion invariant: evidence/tool success can verify the work, but it
	// cannot substitute for a user-visible assistant answer. Recovery above gets
	// first chance to obtain one; if that budget is exhausted, fail closed before
	// either CompletionGate or ExecutionAuthority can mark the turn completed.
	if (!assistantText.trim() || thinkingCapped) {
		yield emitLifecycle("failed", { terminal: true, reason: "incomplete_answer", attempt: attemptMetadata });
		yield {
			type: "error", outcome: "INCONCLUSIVE",
			error: postToolThinking.trim() !== ""
				? "The model produced reasoning but no final answer after recovery attempts. Completion is unconfirmed; existing tool results were preserved."
				: "Provider stopped without a complete final answer; completion is unconfirmed.",
			usage: totalUsage, contextTokens: lastInput, messages: [...messages],
		};
		return "return";
	}
	if (opts.completionGate) {
		const decision = await opts.completionGate.evaluate({
			messages: [...messages],
			attempt: guard.completionAttempt,
			stopReason,
		});
		// Whether the retry budget is spent (a nonterminal-forever stop must
		// become a non-success terminal, never a masquerading success).
		const budgetExhausted =
			guard.completionAttempt >= opts.completionGate.maxCorrectiveRetries;
		// Gate completion fields, narrowed once (only a `complete` decision has
		// them). A `close`/`suspend` transition only ever arises from a complete
		// decision, so these are the values to carry to the caller + mirror.
		const gateOutcome =
			decision.action === "complete" ? decision.outcome : undefined;
		const gateCompletionEvidence =
			decision.action === "complete" ? decision.completionEvidence : undefined;

		// V1.1: classify the gate's evidence decision into an AttemptResult and
		// route it through the durable Execution lifecycle authority. The gate
		// remains the COMPLETION-evidence authority; advanceExecution is the
		// LIFECYCLE-transition authority. When no authority is installed (bare
		// runAgent / sub-agents), fall through to the legacy inline path.
		if (opts.executionAuthority) {
			const attempt: AttemptResult = classifyAttemptResult(
				decision,
				opts.executionAuthority.baseVersion(),
				budgetExhausted,
			);
			const transition: ExecutionTransition =
				opts.executionAuthority.advance(attempt);
			switch (transition.op) {
				case "continue": {
					// Execution stays RUNNING: feed the gate's corrective evidence
					// back and loop, exactly as the legacy retry did, but now the
					// "stay running" decision is a committed lifecycle transition.
					yield { type: "turn_done" };
					if (decision.action === "retry") {
						const retryMsg: ConversationMessage = { type: "system", content: decision.evidence };
						messages.push(retryMsg);
						yield { type: "context_message", contextMessage: retryMsg };
					}
					guard.completionAttempt++;
					guard.identicalTurnStreak = 0;
					guard.lastTurnSignature = "";
					return "continue";
				}
				case "stale":
					// The Execution advanced under this Attempt (another committed
					// transition). The stale result must not overwrite newer state;
					// re-derive from the current committed version on a fresh turn.
					guard.completionAttempt++;
					guard.identicalTurnStreak = 0;
					guard.lastTurnSignature = "";
					if (budgetExhausted) {
						yield emitLifecycle("failed", { terminal: true, reason: "completion_retry_exhausted", attempt: attemptMetadata });
						yield {
							type: "done",
							stopReason,
							outcome: "INCONCLUSIVE",
							completionMessage:
								"Execution advanced concurrently; stale attempt not applied.",
							usage: totalUsage,
							contextTokens: lastInput,
							messages: [...messages],
						};
						yield emitLifecycle("failed", { terminal: true, reason: "stale_attempt", attempt: attemptMetadata });
						return "return";
					}
					return "continue";
				case "suspend":
					// WAITING: durable nonterminal. Surface BLOCKED to the caller.
					yield emitLifecycle("finalizing", { reason: "execution_suspended", attempt: attemptMetadata });
					yield {
						type: "done",
						stopReason,
						outcome: "BLOCKED",
						completionEvidence: gateCompletionEvidence,
						completionMessage: decision.evidence,
						usage: totalUsage,
						contextTokens: lastInput,
						messages: [...messages],
					};
					return "return";
				case "close":
					yield emitLifecycle(transition.status === "verified" ? "completed" : "failed", { terminal: true, attempt: attemptMetadata });
					yield {
						type: "done",
						stopReason,
						// The runtime lifecycle decided the terminal; carry the gate's
						// diagnostic outcome/evidence for the caller + mirror.
						outcome:
							transition.status === "verified" ? gateOutcome : "FAILED",
						completionEvidence: gateCompletionEvidence,
						completionMessage: decision.evidence,
						usage: totalUsage,
						contextTokens: lastInput,
						messages: [...messages],
					};
					return "return";
				case "cancel":
					yield emitLifecycle("cancelled", { terminal: true, attempt: attemptMetadata });
					yield {
						type: "done",
						stopReason,
						outcome: "FAILED",
						completionMessage: "Execution cancelled.",
						usage: totalUsage,
						contextTokens: lastInput,
						messages: [...messages],
					};
					return "return";
			}
		}

		// Legacy inline path (no execution authority installed).
		if (decision.action === "retry") {
			if (budgetExhausted) {
				yield emitLifecycle("failed", { terminal: true, reason: "completion_retry_exhausted", attempt: attemptMetadata });
				yield {
					type: "done",
					stopReason,
					outcome: "FAILED",
					completionMessage: decision.evidence,
					usage: totalUsage,
					contextTokens: lastInput,
					messages: [...messages],
				};
				return "return";
			}
			const retryMsg: ConversationMessage = { type: "system", content: decision.evidence };
			messages.push(retryMsg);
			yield { type: "turn_done" };
			yield { type: "context_message", contextMessage: retryMsg };
			guard.completionAttempt++;
			guard.identicalTurnStreak = 0;
			guard.lastTurnSignature = "";
			return "continue";
		}
		// Canonical terminal lifecycle accompanies the legacy done payload.
		yield emitLifecycle(decision.outcome === "VERIFIED" ? "completed" : "failed", { terminal: true, attempt: attemptMetadata });
		yield {
			type: "done",
			stopReason,
			outcome: decision.outcome,
			completionEvidence: decision.completionEvidence,
			completionMessage: decision.evidence,
			usage: totalUsage,
			contextTokens: lastInput,
			messages: [...messages],
		};
		return "return";
	}
	// No completion gate installed: the model's natural stop is the
	// completion decision. Count ONLY this invocation's successful tool
	// executions; denied, cancelled and failed calls are not evidence.
	const toolResultCount = guard.completedToolCalls;
	// B1 (opt-in): independent cross-model verification gate. Default OFF
	// (NAKATA_VERIFY_GATE / SVELKA_VERIFY_GATE unset or opts.verifyGate unset) => byte-identical to the legacy emit below.
	// On FAIL (or PARTIAL when strict) we re-enter the loop ONCE (Reflexion, arXiv 2303.11366) with the
	// verifier's evidence so the model can fix the work; a persistent FAIL after
	// the retry cap downgrades the evidence instead of a clean VERIFIED.
	// PASS / UNAVAILABLE / null (an unreachable verifier is NOT a
	// judgement and must never block completion) fall through to VERIFIED.
	const isVerifyGateEnabled =
		opts.verifyGate ??
		(process.env.NAKATA_VERIFY_GATE === "1" || process.env.SVELKA_VERIFY_GATE === "1");
	if (isVerifyGateEnabled) {
		// The verifier MUST differ from the actor. opts.verifierModel or smallFastModel()
		// reuses the configured small/fast model; when it equals opts.model no independent
		// model is configured, so skip the gate and emit VERIFIED as today.
		const verifierModel = opts.verifierModel ?? smallFastModel(opts.model);
		if (verifierModel !== opts.model) {
			const parsedMax = Number.parseInt(
				process.env.NAKATA_VERIFY_GATE_MAX_RETRIES ??
				process.env.SVELKA_VERIFY_GATE_MAX_RETRIES ??
				"",
				10,
			);
			const maxRetries =
				opts.verifyGateMaxRetries ??
				(Number.isFinite(parsedMax) && parsedMax >= 0 ? parsedMax : 1);
			const strict =
				opts.verifyGateStrict ??
				(process.env.NAKATA_VERIFY_GATE_STRICT === "1" || process.env.SVELKA_VERIFY_GATE_STRICT === "1");
			const verdict = await runVerification(
				[...messages],
				opts.provider,
				verifierModel,
				{
					actorModel: opts.model,
					signal: opts.signal,
					fallbackModels: [smallFastModel(opts.model), crossModelVerifier(opts.model)]
						.filter((m): m is string => Boolean(m && m !== verifierModel && m !== opts.model)),
				},
			);
			const isRejected = verdict?.verdict === "FAIL" || (strict && verdict?.verdict === "PARTIAL");
			if (isRejected) {
				if (guard.verifyGateRetries < maxRetries) {
					// Reflexion: feed the verifier's evidence back as a corrective
					// user turn and re-enter the loop so the model can fix the work.
					const prefix = verdict?.verdict === "FAIL"
						? "An independent verifier reviewed your work and did NOT confirm the task is complete."
						: "An independent verifier reviewed your work and found it only PARTIALLY complete or unconfirmed.";
					const verifyMsg: ConversationMessage = {
						type: "user",
						content: `${prefix} Reflect on this feedback, then fix the remaining issues before you finish:\n\n${verdict?.evidence ?? ""}`,
					};
					messages.push(verifyMsg);
					yield { type: "turn_done" };
					yield { type: "context_message", contextMessage: verifyMsg };
					guard.verifyGateRetries++;
					guard.identicalTurnStreak = 0;
					guard.lastTurnSignature = "";
					return "continue";
				}
				// Retry cap reached and the work still fails verification: do not
				// emit a clean VERIFIED. Keep the done shape but mark the evidence
				// unconfirmed (least-invasive honest signal).
				guard.verifyGateUnconfirmed = true;
			}
		}
	}
	yield emitLifecycle("completed", {
		terminal: true,
		attempt: attemptMetadata,
	});
	yield {
		type: "done",
		stopReason,
		outcome: "VERIFIED",
		completionEvidence: {
			evidenceComplete: guard.verifyGateUnconfirmed ? false : toolResultCount > 0,
			// A tool result alone says nothing about whether it changed the
			// workspace. The query-scoped observer supplies that classification
			// when available; never turn a read-only call into a mutation claim.
			expectedMutation: false,
			mutations: [],
			tests: [],
			userInputRequired: false,
			toolCallCount: toolResultCount,
			attemptedToolCallCount: toolResultCount,
			continuationIntent: false,
			stopReason,
		},
		usage: totalUsage,
		contextTokens: lastInput,
		// Snapshot the full conversation so a caller (the sub-agent spawner) can
		// store it and resume this same agent later. Copy so post-return reuse
		// of `messages` cannot mutate what the caller persisted.
		messages: [...messages],
	};
	return "return";
}
