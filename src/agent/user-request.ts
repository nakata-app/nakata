// The user's own words in a stored or outgoing user turn.
//
// The harness appends its own blocks to the user turn before the model sees
// it (compiled task context, a dispatch hint, hook guidance, dynamic task
// context, standing preferences). Anything that scores the USER's request —
// dispatch classification, past-evidence retrieval, strategy memory — must
// read only the part before those blocks: their boilerplate ("…run
// verification, then report changed files…") otherwise looks like the
// user's intent (observed: "write hello" routed to a Swarm and matched to a
// learned skill about changed files).

const INJECTED_BLOCK_MARKERS = [
	"\n\n[compiled task context]",
	"\n[compiled task context]",
	"[compiled task context]",
	"\n\n[dispatch hint]",
	"\n[dispatch hint]",
	"[dispatch hint]",
	"\n\n[hook context]",
	"\n[hook context]",
	"[hook context]",
	"\n\n[dynamic task context]",
	"\n[dynamic task context]",
	"[dynamic task context]",
	"\n\n[standing user preferences",
	"\n[standing user preferences",
	"[standing user preferences",
	"\n\n[turn boundary]",
	"\n[turn boundary]",
	"[turn boundary]",
];

/** The user's own request: the text up to the first harness-injected block. */
export function userRequestText(text: string): string {
	let out = text;
	for (const marker of INJECTED_BLOCK_MARKERS) {
		const at = out.indexOf(marker);
		if (at !== -1) out = out.slice(0, at);
	}
	return out.trimEnd();
}

const SYSTEM_REMINDER_RE = /<system-reminder>([\s\S]*?)<\/system-reminder>/gi;
const LEADING_SYSTEM_REMINDER_RE = /^\s*<system-reminder>/i;
const TRAILING_SYSTEM_REMINDER_CLOSE_RE = /<\/system-reminder>\s*$/i;
const REMINDER_SUMMARY_CAP = 160;

export interface UserDisplayText {
	isReminderOnly: boolean;
	text: string;
	hiddenLines: number;
}

function summarizeReminderBody(innerText: string): UserDisplayText {
	const innerLines = innerText
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l.length > 0);
	const first = (innerLines[0] ?? "system reminder").replace(/\s+/g, " ");
	const summary =
		first.length > REMINDER_SUMMARY_CAP
			? `${first.slice(0, REMINDER_SUMMARY_CAP - 1)}…`
			: first;
	return {
		isReminderOnly: true,
		text: summary,
		hiddenLines: Math.max(0, innerLines.length - 1),
	};
}

/**
 * Prepare a stored user/steered message for transcript rendering.
 * Strips harness-injected context blocks and embedded <system-reminder> tags.
 * When a message consists solely of <system-reminder> payload(s) (e.g. background
 * process exits or sub-agent completions), collapses it to a concise single-line
 * summary + hidden line count so it does not flood the transcript.
 */
export function formatUserDisplayText(raw: string): UserDisplayText {
	const base = userRequestText(raw);
	SYSTEM_REMINDER_RE.lastIndex = 0;
	const hasClosed = SYSTEM_REMINDER_RE.test(base);
	if (!hasClosed) {
		// Handle truncated/unclosed leading <system-reminder> payloads (e.g. large
		// background output clipped before the closing tag).
		if (LEADING_SYSTEM_REMINDER_RE.test(base)) {
			return summarizeReminderBody(base.replace(LEADING_SYSTEM_REMINDER_RE, ""));
		}
		return { isReminderOnly: false, text: base, hiddenLines: 0 };
	}
	const reminderChunks: string[] = [];
	const outside = base
		.replace(SYSTEM_REMINDER_RE, (_m, inner: string) => {
			reminderChunks.push(inner);
			return "";
		})
		.trim();
	if (outside.length > 0) {
		// If the message is a single outer <system-reminder>...</system-reminder>
		// whose stdout literally contained "</system-reminder>", the non-greedy
		// match stops early and leaves the remainder (ending in </system-reminder>)
		// as `outside`. Detect that and fold the full outer payload cleanly.
		if (
			LEADING_SYSTEM_REMINDER_RE.test(base) &&
			TRAILING_SYSTEM_REMINDER_CLOSE_RE.test(base) &&
			/<\/system-reminder>/i.test(outside)
		) {
			const outerInner = base
				.replace(LEADING_SYSTEM_REMINDER_RE, "")
				.replace(TRAILING_SYSTEM_REMINDER_CLOSE_RE, "");
			return summarizeReminderBody(outerInner);
		}
		return { isReminderOnly: false, text: outside, hiddenLines: 0 };
	}
	return summarizeReminderBody(reminderChunks.join("\n"));
}
