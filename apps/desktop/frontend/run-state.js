// Pure run-state reducer: separates run state from DOM mutation so streamed
// events are deterministic and testable. reduceRunEvent always returns a new
// state object; callers render from the result.
//
// Feed model: one logical UI item per tool invocation. tool_call appends a
// "running" entry; its tool_result UPDATES that same entry (pending → done /
// error) instead of appending a second row, so the activity feed never shows
// paired "tool started" / "tool result" rows.

export function createRunState() {
	return {
		status: "idle",
		messages: [],
		ledger: [], // one entry per tool invocation + verification lines
		timeline: [], // chronological session map for the timeline rail
		sessionId: null,
		isError: false,
		error: null,
		contextTokens: null,
		usage: null,
		promptHistory: [], // submitted prompts, newest last (composer ↑↓ recall)
	};
}

/**
 * Append a timeline entry; fold streamed assistant text into the open one.
 * Consecutive same-tool entries fold into one row with a repeat counter so a
 * chatty run (25 Bash calls) stays scannable instead of flooding the rail.
 */
function appendTimeline(timeline, entry, fold) {
	if (fold) {
		// Tool calls may sit between text chunks, so the assistant entry being
		// appended to is not necessarily the timeline's last one — find it.
		for (let i = timeline.length - 1; i >= 0; i--) {
			if (timeline[i].kind === "assistant") {
				return [
					...timeline.slice(0, i),
					{ ...timeline[i], text: timeline[i].text + entry.text },
					...timeline.slice(i + 1),
				];
			}
		}
	}
	const last = timeline[timeline.length - 1];
	// Fold consecutive identical tool calls (same name, same target) into the
	// previous row by bumping its count instead of appending a new one.
	if (
		entry.kind === "tool" &&
		last?.kind === "tool" &&
		last.name === entry.name &&
		JSON.stringify(last.input ?? null) === JSON.stringify(entry.input ?? null)
	) {
		return [
			...timeline.slice(0, -1),
			{ ...last, count: (last.count ?? 1) + 1 },
		];
	}
	return [...timeline, entry];
}

function appendMessage(messages, role, text) {
	return [...messages, { role, text }];
}

/** Append a prompt to the composer recall history (newest last, capped). */
export function recallAppend(history, prompt) {
	const trimmed = prompt.trim();
	if (!trimmed) return history;
	const deduped =
		history[history.length - 1] === trimmed
			? history.slice(0, -1)
			: history;
	return [...deduped, trimmed].slice(-50);
}

/**
 * Update the ledger entry for the tool that just finished. Prefers matching
 * by the stream-json tool id; falls back to the most recent still-running
 * entry (the engine emits tool_call → tool_result in order, so this is the
 * same invocation even when ids are absent). Returns null when nothing
 * matched, so callers can fall back to appending.
 */
function settleToolEntry(ledger, event) {
	for (let i = ledger.length - 1; i >= 0; i--) {
		const entry = ledger[i];
		if (entry.kind !== "tool") continue;
		if (event.id && entry.id && entry.id === event.id) {
			return [
				...ledger.slice(0, i),
				{ ...entry, status: "done", result: event.content, isError: toolResultError(event) },
				...ledger.slice(i + 1),
			];
		}
	}
	for (let i = ledger.length - 1; i >= 0; i--) {
		const entry = ledger[i];
		if (entry.kind !== "tool" || entry.status !== "running") continue;
		return [
			...ledger.slice(0, i),
			{ ...entry, status: "done", result: event.content, isError: toolResultError(event) },
			...ledger.slice(i + 1),
		];
	}
	return null;
}

/** stream-json emits `is_error`; callers may pass camelCase `isError`. */
function toolResultError(event) {
	return Boolean(event.isError ?? event.is_error);
}

/** Separator that puts the next text on a fresh paragraph after `text`. */
function paragraphBreak(text) {
	if (!text || text.endsWith("\n\n")) return "";
	return text.endsWith("\n") ? "\n" : "\n\n";
}

export function reduceRunEvent(state, event) {
	switch (event.type) {
		case "submitted":
			return {
				...state,
				status: "running",
				messages: appendMessage(state.messages, "user", event.prompt),
				timeline: appendTimeline(state.timeline, {
					kind: "user",
					text: event.prompt,
					messageIndex: state.messages.length,
				}, false),
				// Keep a bounded composer recall history, newest last, no dups
				// back-to-back.
				promptHistory: recallAppend(state.promptHistory, event.prompt),
			};

		// A message typed mid-run that the live run folded in (CLI `steered`
		// line). It joins the conversation where the agent saw it; the status
		// stays running and the next streamed text opens a fresh assistant reply.
		case "steered":
			if (!event.content) return state;
			return {
				...state,
				messages: [...state.messages, { role: "user", text: event.content, ledgerAt: state.ledger.length }],
				timeline: appendTimeline(state.timeline, {
					kind: "user",
					text: event.content,
					messageIndex: state.messages.length,
				}, false),
				promptHistory: recallAppend(state.promptHistory, event.content),
			};

		case "text": {
			const last = state.messages[state.messages.length - 1];
			const isAppend = last && last.role === "assistant";
			// Text after a tool call is the model's next turn: without a break it
			// glues onto the previous sentence ("...devam ediyorum.## Summary")
			// and a heading or list there no longer parses as Markdown.
			const breakText = isAppend && state.textBreak ? paragraphBreak(last.text) : "";
			const content = breakText + event.content;
			let messages;
			if (isAppend) {
				messages = [
					...state.messages.slice(0, -1),
					{ ...last, text: last.text + content },
				];
			} else {
				messages = appendMessage(state.messages, "assistant", event.content);
			}
			return {
				...state,
				textBreak: false,
				messages,
				// Streamed deltas fold into the open assistant entry; the first
				// chunk opens one carrying the index it occupies in messages.
				timeline: isAppend
					? appendTimeline(
							state.timeline,
							{ kind: "assistant", text: content },
							true,
					  )
					: appendTimeline(
							state.timeline,
							{
								kind: "assistant",
								text: event.content,
								messageIndex: state.messages.length,
							},
							false,
					  ),
			};
		}

		// stream-json emits tool_call; the TUI-flavored tool_start name is kept as
		// an alias so both shapes land in the ledger identically.
		case "tool_call":
		case "tool_start":
			return {
				...state,
				textBreak: true,
				ledger: [
					...state.ledger,
					{
						kind: "tool",
						id: event.id ?? null,
						name: event.name,
						input: event.input,
						status: "running", // pending until its tool_result lands
						result: null,
						isError: false,
					},
				],
				timeline: appendTimeline(
					state.timeline,
					{ kind: "tool", name: event.name, input: event.input },
					false,
				),
			};

		case "tool_result": {
			const settled = settleToolEntry(state.ledger, event);
			return {
				...state,
				ledger: settled ?? [
					...state.ledger,
					{
						kind: "tool",
						id: event.id ?? null,
						name: event.name,
						status: "done",
						result: event.content,
						isError: toolResultError(event),
					},
				],
			};
		}

		case "verification":
			return {
				...state,
				ledger: [
					...state.ledger,
					{
						kind: "verification",
						verdict: event.verdict,
						evidence: event.evidence,
					},
				],
				timeline: appendTimeline(
					state.timeline,
					{ kind: "verify", verdict: event.verdict },
					false,
				),
			};

		case "error": {
			// stream-json emits the message under `content`; the run() caller
			// passes `error`. Accept both so a raw CLI error line never renders
			// as undefined/null in the feed.
			const text = event.error ?? event.content ?? "unknown error";
			return {
				...state,
				status: "error",
				isError: true,
				error: text,
				messages: appendMessage(state.messages, "error", text),
				timeline: appendTimeline(
					state.timeline,
					{
						kind: "error",
						text,
						messageIndex: state.messages.length,
					},
					false,
				),
			};
		}

		// The streamed terminal result line carries real context usage; record it
		// for the status-bar meter. The runner resolves separately with the final
		// message, so this only stores usage data, it never appends prose.
		case "result":
			return {
				...state,
				sessionId: event.session_id ?? state.sessionId,
				isError: Boolean(event.is_error) || state.isError,
				contextTokens: event.context_tokens ?? state.contextTokens,
				usage: event.usage ?? state.usage,
			};

		case "completed":
			return {
				...state,
				status: "completed",
				isError: Boolean(event.isError),
				sessionId: event.sessionId ?? null,
				messages: appendMessage(
					state.messages,
					"assistant",
					event.result || "",
				),
				timeline: appendTimeline(
					state.timeline,
					{
						kind: "assistant",
						text: event.result || "",
						messageIndex: state.messages.length,
					},
					false,
				),
			};

		case "cancelled":
			return {
				...state,
				status: "cancelled",
			};

		default:
			return state;
	}
}
