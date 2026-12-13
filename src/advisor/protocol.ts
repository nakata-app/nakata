// Nakata Advisor — protocol prompt + trigger message.
//
// The advisor's system instruction and the tiny trigger message live here as
// DEFAULTS that a caller can override (settings.advisor.protocolPrompt), so
// nothing is hard-coded into the flow. Two rules from the spec are enforced:
//   1. The trigger message stays SMALL — no diff/source is pasted; the advisor
//      pulls evidence through the read-only advisor tools.
//   2. The advisor is instructed to return exactly one fenced verdict block that
//      the strict parser (verdict-schema.ts) can validate.

/**
 * The minimal trigger message sent to the advisor conversation. Intentionally
 * tiny: it names the checkpoint and tells the advisor to inspect via tools. NO
 * diff, NO source, NO logs inline (that is the whole point of the design).
 */
export function buildTriggerMessage(checkpointId: string): string {
	return [
		"SVELKA ADVISOR CHECKPOINT",
		`Review checkpoint: ${checkpointId}`,
		"Use the connected Nakata advisor tools to independently inspect",
		"the goal, implementation evidence, diff and tests.",
		"Act only as an independent engineering advisor.",
		"Do not assume the worker's interpretation is correct.",
		"Return/submit a verdict using the Nakata Advisor Protocol.",
	].join("\n");
}
