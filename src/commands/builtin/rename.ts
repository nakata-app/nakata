import type { LocalCommand } from "../types.ts";
import { configureWireIdentityContext } from "../../tools/wire.ts";
import { loadSessionMeta, setSessionTitle } from "../../session/meta.ts";

// /rename -- give the current session a name, shown in /resume instead of the
// first-message preview. /rename with no args reports the current name.
export const renameCommand: LocalCommand = {
	type: "local",
	name: "rename",
	description:
		"Name the current session (shown in /resume). /rename <name>, or /rename alone to show it.",
	async execute(input, ctx) {
		const name = input.args.join(" ").trim();

		// Explicit clear: there is no "set to empty" via a bare /rename (that path
		// reads the name), so --clear / - is the way to remove a name.
		if (name === "--clear" || name === "-") {
			setSessionTitle(ctx.cwd, ctx.sessionId, "");
			configureWireIdentityContext({ cwd: ctx.cwd, name: "" });
			return { content: "Session name cleared." };
		}

		if (!name) {
			const cur = loadSessionMeta(ctx.cwd, ctx.sessionId).title;
			return {
				content: cur
					? `Current session name: ${cur}`
					: "This session has no name. Set one with /rename <name>.",
			};
		}

		try {
			const saved = setSessionTitle(ctx.cwd, ctx.sessionId, name);
			configureWireIdentityContext({ cwd: ctx.cwd, name: saved });
			return { content: `Session renamed to: ${saved}` };
		} catch (err) {
			return {
				isError: true,
				content: `Could not save the name: ${
					err instanceof Error ? err.message : String(err)
				}`,
			};
		}
	},
};
