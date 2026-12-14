import type { LocalCommand } from "../types.ts";
import { copyFileSync } from "node:fs";
import {
	readSession,
	rewriteSession,
	resolveSessionPath,
} from "../../session/store.ts";

// /rewind -- roll the session history back to an earlier user turn.
//
// Disk-level: it reads the session file, finds the user turns, and (with an
// argument) truncates the file at the chosen turn so a later read/resume starts
// from there. The cut is irreversible, so the original file is copied to
// "<id>.jsonl.rewind.bak" first. With no argument it only PREVIEWS the turns and
// touches nothing. In a live TUI it does not retroactively rewind the in-memory
// loop; the effect is visible on the next read/resume of this session.

function preview(content: string): string {
	const c = content.replace(/\s+/g, " ").trim();
	return c.length > 60 ? `${c.slice(0, 59)}…` : c || "(empty)";
}

export const rewindCommand: LocalCommand = {
	type: "local",
	name: "rewind",
	description:
		"Roll the session back to an earlier user turn. /rewind lists turns; /rewind <n> truncates.",
	async execute(input, ctx) {
		const messages = readSession(ctx.sessionId, ctx.cwd);
		const userTurns = messages.flatMap((m, i) =>
			m.type === "user" ? [{ m, i }] : [],
		);

		if (userTurns.length === 0) {
			return { content: "Nothing to rewind: this session has no user turns." };
		}

		const arg = input.args[0];

		// No argument: preview the turns, change nothing.
		if (arg === undefined || arg === "") {
			const lines = ["User turns in this session (newest last):"];
			userTurns.forEach((x, idx) => {
				const content =
					x.m.type === "user" ? x.m.content : "";
				lines.push(`  ${idx + 1}. ${preview(content)}`);
			});
			lines.push(
				"",
				`Run /rewind <n> to delete turn <n> and everything after it ` +
					`(1..${userTurns.length}). The original is backed up first.`,
			);
			return { content: lines.join("\n") };
		}

		// Argument: must be a 1-based turn number in range.
		const n = Number(arg);
		if (!Number.isInteger(n) || n < 1 || n > userTurns.length) {
			return {
				isError: true,
				content:
					`Invalid turn: "${arg}". This session has ${userTurns.length} ` +
					`user turn${userTurns.length === 1 ? "" : "s"} (use 1..${userTurns.length}).`,
			};
		}

		const cut = userTurns[n - 1].i; // message index of the chosen user turn
		const kept = messages.slice(0, cut);
		const removed = messages.length - kept.length;

		const path = resolveSessionPath(ctx.cwd, ctx.sessionId);
		const backup = `${path}.rewind.bak`;
		try {
			copyFileSync(path, backup);
		} catch (err) {
			return {
				isError: true,
				content: `Rewind aborted: could not back up the session (${
					err instanceof Error ? err.message : String(err)
				}). Nothing was changed.`,
			};
		}
		rewriteSession({ path }, kept);

		return {
			content:
				`Rewound to before turn ${n}. Removed ${removed} message` +
				`${removed === 1 ? "" : "s"}; ${kept.length} kept.\n` +
				`Backup: ${backup}\n` +
				`Note: in a live TUI this does not undo the open conversation in ` +
				`memory; it takes effect on the next read/resume of this session.`,
		};
	},
};
