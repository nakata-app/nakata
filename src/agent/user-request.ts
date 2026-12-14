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
