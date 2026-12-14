// BotSend: a bot hands a task (or leaves a note) for another bot on its
// talksTo list, through the shared bot board (src/bots/board.ts). Registered
// only inside a bot run (NAKATA_BOT_NAME), where the sender is known.

import { homedir } from "node:os";
import { loadBot, spawnDetachedRun } from "../bots/bot.ts";
import { MAX_HOPS, postMessage } from "../bots/board.ts";
import { newRunId } from "../bots/runs.ts";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";

const fail = (content: string): ToolResultData => ({ content, isError: true });

export function makeBotSendTool(home: () => string = homedir): Tool {
	return {
		name: "BotSend",
		description:
			"Hand a task to another bot you work with, or leave it a note. A task starts that bot " +
			"right away with your text; its answer comes back to you on the shared board in your " +
			"next run (do not wait for it in this run). A note is only shown to it next time it runs.",
		inputSchema: {
			type: "object",
			properties: {
				to: { type: "string", description: "The other bot's name (one of the bots you may talk to)" },
				text: { type: "string", description: "The task or note, self-contained: the other bot cannot see your conversation" },
				kind: { type: "string", enum: ["task", "note"], description: "task (default) starts it; note just informs it" },
			},
			required: ["to", "text"],
			additionalProperties: false,
		},
		readOnly: false,

		async execute(input: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResultData> {
			const from = process.env.NAKATA_BOT_NAME ?? "";
			const sender = from ? loadBot(from, home()) : null;
			if (!sender) return fail("BotSend works only inside a bot run");
			const to = typeof input.to === "string" ? input.to.trim() : "";
			const text = typeof input.text === "string" ? input.text.trim() : "";
			const kind = input.kind === "note" ? "note" : "task";
			if (!text) return fail("text is required");
			if (!(sender.talksTo ?? []).includes(to)) return fail(`${from} may not message ${to}; allowed: ${(sender.talksTo ?? []).join(", ") || "none"}`);
			if (!loadBot(to, home())) return fail(`no bot named ${to}`);
			const hops = Number(process.env.NAKATA_BOT_HOPS ?? 0) + 1;
			if (kind === "task" && hops > MAX_HOPS) return fail(`hand-off chain is already ${MAX_HOPS} bots deep; finish the work here instead`);
			const message = postMessage({ from, to, kind, text, hops }, home());
			if (kind === "task") {
				spawnDetachedRun(to, ["--run-id", newRunId(), "--trigger", "bot", "--from", from, "--reply-to", message.id, "--hops", String(hops), "--", text]);
				return { content: `Sent task ${message.id} to ${to}. Its answer will be on the board for your next run.` };
			}
			return { content: `Left note ${message.id} for ${to}.` };
		},
	};
}

export const botSendTool = makeBotSendTool();
