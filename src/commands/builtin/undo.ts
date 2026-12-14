import type { LocalCommand } from "../types.ts";
import { createUndoLog } from "../../tools/undo-log.ts";

/**
 * /undo — roll back the agent's most recent file mutation (Write/Edit/MultiEdit).
 *
 * The undo log is per-session and per-cwd (stored at <cwd>/.svelka/undo/<id>.jsonl),
 * so this only ever touches files the current agent session actually changed in
 * this directory. All restore/removal operations go through UndoLog so path
 * hardening and hash-chain verification cannot be bypassed by the command.
 *
 * Usage:
 *   /undo            → undo the most recent mutation
 *   /undo list       → show the recorded mutations (oldest first)
 *   /undo <n>        → undo the n-th most recent mutation (1 = most recent)
 */
export const undoCommand: LocalCommand = {
	type: "local",
	name: "undo",
	description:
		"Roll back the agent's most recent file change (Write/Edit/MultiEdit). Use /undo list to see recorded changes.",
	async execute(input, ctx) {
		const log = createUndoLog(ctx.cwd, ctx.sessionId);
		const args = (input.args ?? []) as string[];

		let entries: ReturnType<typeof log.list>;
		try {
			entries = log.list();
		} catch (error) {
			return {
				content: `Undo log integrity check failed: ${
					error instanceof Error ? error.message : String(error)
				}`,
				isError: true,
			};
		}

		// /undo list — show recorded mutations.
		if (args[0] === "list") {
			if (entries.length === 0) {
				return { content: "No file changes recorded for this session." };
			}
			const lines = [`Undo log (${entries.length} change(s), oldest first):`];
			for (const entry of entries) {
				const rel = entry.path.startsWith(ctx.cwd)
					? entry.path.slice(ctx.cwd.length + 1)
					: entry.path;
				const when = new Date(entry.at)
					.toISOString()
					.replace("T", " ")
					.slice(0, 19);
				lines.push(`  #${entry.seq + 1}  [${entry.tool}]  ${rel}  (${when})`);
			}
			lines.push(
				"",
				"Run /undo to undo the most recent change, or /undo <n> for a specific one.",
			);
			return { content: lines.join("\n") };
		}

		// /undo <n> — undo the n-th most recent (1 = most recent).
		let target = 1;
		if (args.length > 0) {
			const parsed = Number(args[0]);
			if (!Number.isInteger(parsed) || parsed < 1) {
				return {
					content:
						"Usage: /undo (most recent), /undo <n> (n-th most recent), or /undo list.",
					isError: true,
				};
			}
			target = parsed;
		}

		if (entries.length === 0) {
			return { content: "No file changes recorded for this session." };
		}
		if (target > entries.length) {
			return {
				content: `Only ${entries.length} change(s) recorded; cannot undo #${target}.`,
				isError: true,
			};
		}

		let entry: (typeof entries)[number] | null;
		try {
			entry = log.undo(target);
		} catch (error) {
			return {
				content: `Undo failed: ${
					error instanceof Error ? error.message : String(error)
				}`,
				isError: true,
			};
		}
		if (!entry) {
			return {
				content: `Only ${entries.length} change(s) recorded; cannot undo #${target}.`,
				isError: true,
			};
		}

		const rel = entry.path.startsWith(ctx.cwd)
			? entry.path.slice(ctx.cwd.length + 1)
			: entry.path;
		return {
			content: `Undid [${entry.tool}] on ${rel}. File restored to its state before that change.`,
		};
	},
};
