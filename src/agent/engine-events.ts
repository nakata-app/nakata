import type { ConversationMessage, TokenUsage, ToolCall, ActivityPhase, ProviderFailure } from "../types/core.ts";
import type { CompletionEvidence, EpisodeOutcomeStatus } from "../evolution/types.ts";
import type { LifecycleEvent } from "./lifecycle.ts";

export interface EngineEvent {
	type:
		| "turn_started"
		| "text"
		| "thinking"
		| "tool_call"
		| "tool_progress"
		| "tool_output"
		| "assistant_committed"
		| "tool_result"
		| "turn_done"
		| "usage"
		| "steered"
		| "context_message"
		| "activity"
		| "lifecycle"
		| "done"
		| "error";
	content?: string;
	/** Internal conversation message appended by the engine (system notices,
	 *  recovery nudges, gate feedback) that must be persisted in exact wire order
	 *  by the query layer so session reloads preserve the prompt-cache prefix. */
	contextMessage?: ConversationMessage;
	/** Typed backend lifecycle state. Consumers must project this, not infer it. */
	lifecycle?: LifecycleEvent;
	/** Epoch ms when the agent's current turn began its provider call. Attached to
	 *  the synchronous `turn_started` event (emitted BEFORE the provider stream,
	 *  so the UI can show the spinner/elapsed during time-to-first-token instead
	 *  of dead air) and forwarded on every turn event so a running turn keeps its
	 *  stable start anchor even when the caller batches events. */
	startedAt?: number;
	toolCall?: ToolCall;
	/** Live args-growth ping while a tool call is still streaming (before it seals),
	 *  so the UI can show a large Edit/Write filling up instead of dead air. */
	toolProgress?: { name: string; chars: number; index: number };
	toolResult?: { toolCallId: string; content: string; isError?: boolean; images?: import("../types/core.ts").ImageContent[] };
	/** Live partial output chunk while a tool is still executing (Bash stdout/
	 *  stderr, repl output, etc.). Emitted by the tool layer via the turn
	 *  context's onPartial sink; lets the TUI stream output into the running
	 *  tool card / overlay before the sealed tool_result arrives. */
	toolOutput?: { toolCallId: string; chunk: string };
	/** Narrated activity-stream row (dual-channel). Synthesized by the
	 *  orchestrator (runQuery), never by the engine loop itself:
	 *  - `message` is the model's brief PUBLIC interstitial text that preceded a
	 *    tool call (channel extraction; the model's own words, zero extra
	 *    tokens, hidden reasoning never used).
	 *  - `phase` is the DETERMINISTIC factual spine (tool-category / error
	 *    derivation), not a model claim.
	 *  - `importance` drives display weight.
	 *  Consumers without activity support ignore it (default case). */
	activity?: {
		id?: string;
		phase?: ActivityPhase;
		message: string;
		importance?: "major" | "quiet";
	};
	error?: string;
	/** Safe provider failure identity, forwarded from the transport unchanged. */
	providerFailure?: ProviderFailure;
	stopReason?: string;
	/** Completion verdict. Missing or interrupted output is never VERIFIED. */
	outcome?: EpisodeOutcomeStatus;
	completionEvidence?: CompletionEvidence;
	completionMessage?: string;
	/** GOAL-level truth, distinct from `outcome` (which is the ACT/episode
	 *  verdict). Set by the lifecycle reconciler on the terminal done event when
	 *  an active goal exists: true only when every acceptance criterion is
	 *  verified AND no blocking obligation remains. A VERIFIED act can coexist
	 *  with goalSatisfied === false. Absent on pure-chat turns / no active goal. */
	goalSatisfied?: boolean;
	/** Cumulative token usage for the run, attached to the final 'done' event. */
	usage?: TokenUsage;
	/** Real current context size: the input tokens of the LAST provider call this
	 *  run (full system prompt + tools + history). NOT the cumulative sum. Attached
	 *  to the final 'done' event so the TUI can show the true context occupancy. */
	contextTokens?: number;
	/** Full conversation (input + every assistant turn + tool results) at the moment
	 *  the agent finished. Attached ONLY to the final 'done' event so a caller can
	 *  persist it and resume the SAME agent later (sub-agent continuation). */
	messages?: ConversationMessage[];
}
