import { forkSessionAt, readSession } from "../../session/store.ts";
import type { LocalCommand } from "../types.ts";

function preview(content: string): string {
	const oneLine = content.replace(/\s+/g, " ").trim();
	return oneLine.length > 72 ? `${oneLine.slice(0, 69)}…` : oneLine || "(empty)";
}

export const treeCommand: LocalCommand = {
	type: "local",
	name: "tree",
	description: "Show the current session timeline and branch from a user turn.",
	async execute(input, ctx) {
		const messages = readSession(ctx.sessionId, ctx.cwd);
		const turns = messages.flatMap((message, index) =>
			message.type === "user"
				? [{ index, text: preview(message.content) }]
				: [],
		);
		if (turns.length === 0) return { content: "No user turns to branch from." };
		const arg = input.args[0];
		if (arg !== undefined) {
			const turn = Number(arg);
			if (!Number.isInteger(turn) || turn < 1 || turn > turns.length) {
				return { content: `Invalid branch turn: ${arg}. Use 1..${turns.length}.`, isError: true };
			}
			const branch = forkSessionAt(ctx.sessionId, turns[turn - 1]!.index, ctx.cwd);
			return { content: `Created branch ${branch.id.slice(0, 8)} from turn ${turn}.` };
		}
		return {
			content: [
				`Session tree · ${ctx.sessionId.slice(0, 8)}`,
				"",
				...turns.map((turn, index) => `  ${index + 1}. ${turn.text}`),
				"",
				`Run /tree <turn> to create a branch from that user turn.`,
			].join("\n"),
		};
	},
};
