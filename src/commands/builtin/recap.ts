import type { LocalCommand } from "../types.ts";
import {
	formatClosedSessionsCard,
	listClosedSessionDigests,
} from "../../session/closed-digest.ts";

// /recap (no args): opens an interactive chooser in the TUI (current vs closed vs focus).
// /recap now | /recap <focus>: detailed model recap of the current session (TUI).
// /recap closed: offline digests of the last 5 closed sessions — works here
// too (headless + TUI), because it only reads JSONL and never hits the model.
export const recapCommand: LocalCommand = {
	type: "local",
	name: "recap",
	description:
		"Where you left off. /recap opens options; /recap now | closed | <focus>.",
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
				"/recap (current session) needs the interactive TUI (model call). " +
				"In the TUI use /recap to choose, /recap now, or /recap <focus>. " +
				"In headless use /recap closed for offline digests of the last 5 closed sessions.",
		};
	},
};
