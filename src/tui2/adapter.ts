import type { EngineEvent } from "../agent/engine.ts";
import { redactSecrets } from "../agent/secret-guard.ts";
import type { TurnEvent } from "../interactive-core/turn-state.ts";
import { forDisplayResult, toolDiff, toolPreview } from "./shared/reducer.ts";

// Provider tool-call ids correlate one call/result pair, but providers are not
// required to make them session-global. TurnState row ids *are* session-long
// identities, so reusing a provider id on a later turn must never mutate an old
// completed card. Keep only ACTIVE correlations and give every invocation a
// fresh display identity; the scalar sequence is bounded memory regardless of
// session length. An unmatched late output/result falls back to the provider id
// and is ignored by TurnState unless a live row with that id actually exists.
let toolDisplaySequence = 0;
const activeToolDisplayIds = new Map<string, string>();

function beginToolDisplayId(providerId: string): string {
	const displayId = `toolcall-${++toolDisplaySequence}-${providerId}`;
	activeToolDisplayIds.set(providerId, displayId);
	if (activeToolDisplayIds.size > 1024) {
		const oldest = activeToolDisplayIds.keys().next().value;
		if (oldest !== undefined) activeToolDisplayIds.delete(oldest);
	}
	return displayId;
}

function activeToolDisplayId(providerId: string): string {
	return activeToolDisplayIds.get(providerId) ?? providerId;
}

function finishToolDisplayId(providerId: string): string {
	const displayId = activeToolDisplayId(providerId);
	activeToolDisplayIds.delete(providerId);
	return displayId;
}

function planItems(
	name: string,
	input: unknown,
): Array<{ text: string; status: string }> | undefined {
	if (!/^(?:update_plan|TodoWrite)$/i.test(name)) return undefined;
	const source = input as { plan?: unknown; todos?: unknown } | null;
	const raw = Array.isArray(source?.plan)
		? source.plan
		: Array.isArray(source?.todos)
			? source.todos
			: [];
	const items = raw.flatMap((item) => {
		if (!item || typeof item !== "object") return [];
		const record = item as Record<string, unknown>;
		const text =
			typeof record.step === "string"
				? record.step
				: typeof record.content === "string"
					? record.content
					: "";
		if (!text) return [];
		return [{ text, status: typeof record.status === "string" ? record.status : "pending" }];
	});
	return items.length > 0 ? items : undefined;
}

/**
 * Map an engine event onto the bounded interactive-core TurnEvent stream.
 * The active TUI renders from TurnState (bounded rows/bytes). This adapter
 * projects each engine event once; orchestration notices use the same state.
 *
 * Events that carry no renderable content (usage, done without a message)
 * map to null and are skipped by the caller.
 */
export function engineEventToTurnEvent(ev: EngineEvent): TurnEvent | null {
	switch (ev.type) {
		case "lifecycle": {
			const lifecycle = ev.lifecycle;
			if (!lifecycle) return null;
			// Backend lifecycle stays canonical truth on EngineEvent; the transcript
			// only surfaces states that are useful to a watching user. Normal
			// mechanical churn (provider wait, streaming, tool running, continuing,
			// finalizing, completed) is transient working state and is projected as
			// the live status area by the renderer, NOT as accumulating history
			// rows — so it maps to null here.
			//
			// A slow provider remains transient state, never a transcript notice.
			// Retries, fallbacks, hard failures and cancellations remain visible.
			if (lifecycle.state === "recovering") {
				return {
					type: "system",
					content: lifecycle.status === "fallback" ? "Switched to a backup provider" : "Retrying…",
					isError: false,
					dismissOnEsc: true,
				};
			}
			if (lifecycle.state === "failed") {
				activeToolDisplayIds.clear();
				return { type: "system", content: "Run failed", isError: true };
			}
			if (lifecycle.state === "cancelled") {
				activeToolDisplayIds.clear();
				return { type: "system", content: "Cancelled", isError: false, dismissOnEsc: true };
			}
			// provider_wait / streaming / tool_running / continuing / finalizing /
			// completed: transient, no transcript row.
			return null;
		}

		case "text":
			return ev.content ? { type: "text", content: ev.content } : null;
		case "thinking":
			return ev.content ? { type: "thinking", content: ev.content } : null;
		case "tool_call": {
			if (!ev.toolCall) return null;
			const items = planItems(ev.toolCall.name, ev.toolCall.input);
			return {
				type: "tool_start",
				id: beginToolDisplayId(ev.toolCall.id),
				name: ev.toolCall.name,
				preview:
					items?.find((item) => item.status === "in_progress")?.text ??
					toolPreview(ev.toolCall.name, ev.toolCall.input),
				diff: toolDiff(ev.toolCall.name, ev.toolCall.input),
				...(items ? { planItems: items } : {}),
			};
		}
		case "tool_progress":
			// Live args-growth ping; the core TUI shows the pending tool line via
			// the tool_start row's live status, so no separate event is needed.
			return null;
		case "tool_result": {
			if (!ev.toolResult) return null;
			// Engine history intentionally keeps the raw tool result so the model can
			// use credentials/private data it legitimately read. The display channel
			// must never echo those values to the operator transcript.
			const display = forDisplayResult(redactSecrets(ev.toolResult.content ?? "").text);
			return {
				type: "tool_finish",
				id: finishToolDisplayId(ev.toolResult.toolCallId),
				content: display.result,
				isError: !!ev.toolResult.isError,
			};
		}
		case "tool_output":
			// Live partial output while a tool runs; turn-state appends it to the
			// running tool row (bounded) and the TUI overlay streams it. This event
			// bypasses persisted-output guards, so redact credential shapes here.
			if (!ev.toolOutput || !ev.toolOutput.chunk) return null;
			return {
				type: "tool_output",
				id: activeToolDisplayId(ev.toolOutput.toolCallId),
				chunk: redactSecrets(ev.toolOutput.chunk).text,
			};
		case "steered":
			// A queued mid-turn message lands in the transcript as a USER row with
			// the steered marker (rendered with a ↳ + status dot) — not as a grey
			// system line, so the user's own words never read as agent chatter.
			return ev.content
				? { type: "user", content: ev.content, steered: true }
				: null;
		case "activity":
			// Narrated activity row (narration → action → result): the model's
			// public interstitial text plus the deterministic phase. The held
			// narration is never emitted as an assistant text row, so this maps
			// exactly one row per narration.
			return ev.activity?.message
				? {
						type: "activity",
						id: ev.activity.id,
						message: ev.activity.message,
						...(ev.activity.phase ? { phase: ev.activity.phase } : {}),
						...(ev.activity.importance
							? { importance: ev.activity.importance }
							: {}),
					}
				: null;
		case "error":
			activeToolDisplayIds.clear();
			return {
				type: "system",
				content: `error: ${ev.error ?? "unknown"}`,
				isError: true,
			};
		case "done":
			activeToolDisplayIds.clear();
			return ev.completionMessage
				? { type: "system", content: ev.completionMessage, isError: false }
				: { type: "finish" };
		case "usage":
		case "turn_done":
			return null;
		default:
			return null;
	}
}
