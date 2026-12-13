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
export const RECAP_RECENT = 30;
const RECAP_MAX_TOKENS = 2048;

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
	"You write a very short 'where you left off' recap for a user returning to a coding session.";

const RECAP_PROMPT = `The user stepped away from a coding session and is coming back. Write a SHORT recap so they can resume instantly.

Based STRICTLY on the conversation above, produce a concise recap:
- Format the recap as two numbered sections titled exactly "1) Devam edilen iş" and "2) Sıradaki adım".
- Put ONE blank line before each section title. Never use "#" headings.
- Under each section title, write 1 or 2 bullet lines beginning with "- ". Each bullet is one short plain sentence, at most 15 words.
- No file paths, commit hashes, test counts or code identifiers unless the user cannot act without them.
- "2) Sıradaki adım" lists only work that is still NOT done at the end of the conversation. Drop anything the conversation shows as finished. If nothing is left, write "- Yok".
- Respond in the SAME language the user was writing in.

Do not invent progress. If uncertain, say so. Do not use code fences or a separate recap title.`;

/**
 * Summarise the last RECAP_RECENT messages into an away-summary via the injected
 * provider (a small/cheap model is appropriate, the caller chooses `model`, e.g.
 * deepseek-flash). Returns null on empty history; model failures throw
 * (with the model id in the message) so the caller can surface the cause —
 * the idle path catches and drops them, the explicit /recap path shows them.
 */
export async function buildAwaySummary(
	messages: ConversationMessage[],
	provider: LLMProvider,
	model: string,
	options: { signal?: AbortSignal } = {},
): Promise<AwaySummary | null> {
	options.signal?.throwIfAborted();
	if (messages.length === 0) return null;
	const recent = messages.slice(-RECAP_RECENT);
	const lastUser =
		[...recent].reverse().find((m) => m.type === "user")?.content ?? null;

	const summaryInput: ConversationMessage[] = [
		...recent,
		{ type: "user", content: RECAP_PROMPT },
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

/** Pure: render the away-summary as a recap card. The summary is already in
 *  the user's language: two numbered sections separated by a blank line.
 *  The "※ recap:" prefix is what the transcript section-card renderer keys on
 *  to draw the divider and the multiline body. Blank lines are PRESERVED
 *  (they are the paragraph break between the sections); only runs of blanks
 *  collapse to one. Capped at RECAP_MAX_LINES non-blank lines as a safety
 *  band so a chatty model can never flood the card: 2 section titles + up to
 *  2 bullets each, as the prompt asks. */
const RECAP_MAX_LINES = 6;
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
