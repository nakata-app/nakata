// Away Summary / Recap (standalone capability, clean-room implementation).
//
// When the interactive session has been idle for RECAP_IDLE_MS (default 10 min) and
// SVELKA_AWAY_SUMMARY=1, the last RECAP_RECENT messages are summarised by a small
// model into a "where you left off" card printed back into the chat.
//
// This module is the provider-agnostic CORE: the idle check and message selection
// are pure; the summary model call is injected (a LLMProvider), so the whole
// mechanism is testable without a live model. The TUI wires an idle timer to it.

import type { LLMProvider } from "../provider/provider.ts";
import type { ConversationMessage } from "../types/core.ts";

/** Idle threshold before an away-summary fires (10 minutes). */
export const RECAP_IDLE_MS = 10 * 60 * 1000;
/** How many of the most recent messages get summarised. */
export const RECAP_RECENT = 120;
const RECAP_MAX_TOKENS = 4096;

export interface AwaySummary {
	/** The model's "where you left off" recap text. */
	summary: string;
	/** The most recent user message (for the "you asked" line), or null. */
	lastUser: string | null;
	/** How many messages were fed to the summariser. */
	messageCount: number;
}

/**
 * Pure: has the session been idle long enough to fire an away-summary?
 * `nowMs`/`lastActivityMs` are epoch millis; `idleMs` defaults to RECAP_IDLE_MS.
 */
export function shouldRecap(
	lastActivityMs: number,
	nowMs: number,
	idleMs: number = RECAP_IDLE_MS,
): boolean {
	return nowMs - lastActivityMs >= idleMs;
}

/**
 * Pure: is a completed recap still for the CURRENTLY active session?
 *
 * buildAwaySummary is a multi-second async model call that only fires while
 * idle (no busy gate protects it), so the user is free to /resume or start a
 * fresh session before it resolves. A recap built for a session the caller has
 * since navigated away from must never be applied to whatever session is now
 * active — the transcript it would land on has already been cleared and
 * repopulated with different history (a cross-session content leak).
 */
export function isRecapCurrent(
	recapSessionId: string,
	currentSessionId: string,
): boolean {
	return recapSessionId === currentSessionId;
}

const RECAP_SYSTEM =
	"You write thorough, concrete 'where you left off' technical recaps for a developer returning to a coding session.";

function buildRecapPrompt(focus?: string): string {
	const focusLine = focus?.trim()
		? `\n- Focus especially on: ${focus.trim()}`
		: "";
	return `The user wants a complete, resume-ready recap of this coding session based STRICTLY on the conversation and any earlier summary above.

Produce a detailed, factual recap structured with these four bold section headers separated by one blank line:
**Goal & Scope**
**Completed & Verified**
**In Progress / Open Issues**
**Next Steps**

Rules:
- Under each section header, write concise "- " bullet points with specific technical facts (exact file paths, symbols, commands, versions, errors, and observed test/verification counts) whenever present in the conversation.
- Distinguish clearly between work that was implemented/verified and work still pending or blocked; write "- None" under Next Steps if nothing remains.
- Include only facts directly supported by the session; never invent progress, test results, or file paths.
- Respond in the language the user has been writing in (default to English if mixed or unclear).${focusLine}
- Do not add a separate outer title or wrap the whole recap in a fenced code block.`;
}

/**
 * Summarise recent session messages (and an optional compacted prior summary)
 * into a detailed away-summary via the injected provider. Returns null on empty
 * history; model failures throw (with the model id in the message) so callers
 * can surface the cause.
 */
export async function buildAwaySummary(
	messages: ConversationMessage[],
	provider: LLMProvider,
	model: string,
	options: { signal?: AbortSignal; focus?: string; previousSummary?: string } = {},
): Promise<AwaySummary | null> {
	options.signal?.throwIfAborted();
	const priorSummary = options.previousSummary?.trim();
	if (messages.length === 0 && !priorSummary) return null;
	const recent = messages.slice(-RECAP_RECENT);
	const lastUser =
		[...recent].reverse().find((m) => m.type === "user")?.content ?? null;

	const summaryInput: ConversationMessage[] = [
		...(priorSummary
			? [{ type: "system" as const, content: `Earlier session context summary:\n${priorSummary}` }]
			: []),
		...recent,
		{ type: "user", content: buildRecapPrompt(options.focus) },
	];

	let raw: string;
	try {
		raw = await provider.completeSync({
			model,
			systemPrompt: RECAP_SYSTEM,
			messages: summaryInput,
			tools: [],
			maxTokens: RECAP_MAX_TOKENS,
			signal: options.signal,
		});
		options.signal?.throwIfAborted();
	} catch (error) {
		options.signal?.throwIfAborted();
		// Operator cancellation already propagated above; anything else is a real
		// failure (402 balance, bad model id, network). Surface it so /recap is
		// debuggable instead of silently showing nothing.
		throw new Error(
			`Recap model call failed (${model}): ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	const summary = raw.trim();
	if (!summary) return null;
	return { summary, lastUser, messageCount: recent.length };
}

/** Pure: render the away-summary as a recap card.
 *  The "※ recap:" prefix is what the transcript section-card renderer keys on
 *  to draw the card container and multiline Markdown body. Blank lines are
 *  PRESERVED as section breaks; runs of blanks collapse to one. Capped at
 *  RECAP_MAX_LINES non-blank lines as a safety bound against runaway output. */
export const RECAP_MAX_LINES = 48;
export function formatRecapCard(s: AwaySummary): string {
	const lines: string[] = [];
	let content = 0;
	for (const rawLine of s.summary.split("\n")) {
		const l = rawLine.trim();
		if (!l) {
			// keep a single blank as a paragraph break, never leading/trailing runs
			if (lines.length > 0 && lines[lines.length - 1] !== "") lines.push("");
			continue;
		}
		if (content >= RECAP_MAX_LINES) break;
		lines.push(l);
		content++;
	}
	while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	return `※ recap:\n${lines.join("\n")}`;
}
