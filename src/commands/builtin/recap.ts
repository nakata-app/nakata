import type { LocalCommand } from "../types.ts";
import {
	formatClosedSessionsCard,
	listClosedSessionDigests,
} from "../../session/closed-digest.ts";

// /recap (no args): small model call for current session — TUI intercept.
// /recap closed: offline digests of the last 5 closed sessions — works here
// too (headless + TUI), because it only reads JSONL and never hits the model.
export const recapCommand: LocalCommand = {
	type: "local",
	name: "recap",
	description:
		"Where you left off. /recap = this session (TUI). /recap closed = last 5 closed (offline).",
	// Not interactiveOnly: /recap closed is useful in headless after a crash.
	async execute(input, ctx) {
		const sub = (input.args[0] ?? "").toLowerCase();
		if (sub === "closed" || sub === "last" || sub === "sessions") {
			const digests = listClosedSessionDigests(ctx.cwd, {
				excludeId: ctx.sessionId,
				limit: 5,
			});
			return {
				content: formatClosedSessionsCard(
					digests,
					"Last closed sessions (offline digest):",
				),
			};
		}
		return {
			content:
				"/recap (current session) needs the interactive TUI (small model call). " +
				"In headless use /recap closed for offline digests of the last 5 closed sessions. " +
				"On connection drop the TUI also prints that card automatically.",
		};
	},
};
