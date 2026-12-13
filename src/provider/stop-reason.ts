// Provider stop reasons arrive over the wire from a gateway or an upstream
// model server we do not control. The value flows into run results, episode
// records and the TUI's "error:" row, so a free-form string there reaches the
// operator verbatim. Observed 2026-09-30..10-03: an upstream returned
// "model yanıtı zamanında tamamlanmadı - istek sonucu belirsiz" (Turkish,
// free text) as stop_reason, which the TUI printed as an error. Errors shown
// by this product are English; accept only known protocol codes and map
// everything else to one fixed English code.

const KNOWN_STOP_REASONS = new Set([
	// Anthropic Messages
	"end_turn",
	"max_tokens",
	"stop_sequence",
	"tool_use",
	"pause_turn",
	"refusal",
	"model_context_window_exceeded",
	// OpenAI chat completions (also what the gateway's OpenAI wire returns)
	"stop",
	"length",
	"tool_calls",
	"function_call",
	"content_filter",
]);

/** Code used for any stop reason that is not a known protocol value. */
export const UNRECOGNIZED_STOP_REASON = "unrecognized_stop_reason";

/**
 * Pass known protocol stop reasons through unchanged; replace anything else
 * (free text, another language, an unexpected code) with
 * UNRECOGNIZED_STOP_REASON. undefined/null/empty stay undefined so "the
 * provider said nothing" is still distinguishable.
 */
export function normalizeStopReason(raw: unknown): string | undefined {
	if (raw === undefined || raw === null || raw === "") return undefined;
	if (typeof raw !== "string") return UNRECOGNIZED_STOP_REASON;
	return KNOWN_STOP_REASONS.has(raw) ? raw : UNRECOGNIZED_STOP_REASON;
}
