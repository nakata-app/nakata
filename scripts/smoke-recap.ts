#!/usr/bin/env bun

// Smoke test for the away-summary / recap core (src/recap/recap.ts). Hermetic: the
// idle check and message selection are pure; the summary model call is exercised
// against a mock provider, so no live model / balance is needed.

import { dispatchCommand } from "../src/commands/dispatch.ts";
import { buildCommandRegistry } from "../src/commands/index.ts";
import { parseSlashCommand } from "../src/commands/parser.ts";
import type { CommandContext } from "../src/commands/types.ts";
import type { LLMProvider } from "../src/provider/provider.ts";
import {
	buildAwaySummary,
	formatRecapCard,
	RECAP_IDLE_MS,
	RECAP_RECENT,
	shouldRecap,
} from "../src/recap/recap.ts";
import type { ConversationMessage } from "../src/types/core.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

const user = (c: string): ConversationMessage => ({ type: "user", content: c });
const asst = (c: string): ConversationMessage => ({ type: "assistant", content: c });
const mock = (out: string): LLMProvider =>
	({ completeSync: async () => out }) as unknown as LLMProvider;

async function main(): Promise<void> {
	// ── shouldRecap (pure idle gate) ────────────────────────────────────────────
	check("shouldRecap false just below threshold", shouldRecap(1000, 1000 + RECAP_IDLE_MS - 1) === false);
	check("shouldRecap true at threshold", shouldRecap(1000, 1000 + RECAP_IDLE_MS) === true);
	check("shouldRecap honours a custom idle window", shouldRecap(0, 99, 100) === false && shouldRecap(0, 100, 100) === true);

	// ── buildAwaySummary against a mock provider ────────────────────────────────
	{
		const m = mock("Working on X. State: Y in progress. Next: Z.");
		const msgs = [user("FIRST"), asst("ok"), user("LAST_USER_MARKER")];
		const r = await buildAwaySummary(msgs, m, "deepseek-v4-flash");
		check("buildAwaySummary returns the model summary", r !== null && r.summary.includes("Working on X"));
		check("buildAwaySummary captures the last user message", r?.lastUser === "LAST_USER_MARKER");
		check("buildAwaySummary counts the summarised messages", r?.messageCount === 3);
	}

	// model failure throws with the model id in the message (402 balance, bad id, network)
	{
		const boom = { completeSync: async () => { throw new Error("402 no balance"); } } as unknown as LLMProvider;
		let thrown: string | null = null;
		try {
			await buildAwaySummary([user("x")], boom, "m");
		} catch (error) {
			thrown = error instanceof Error ? error.message : String(error);
		}
		check("buildAwaySummary throws on model failure (e.g. no balance)", thrown !== null && thrown.includes("402 no balance") && thrown.includes("(m)"));
	}

	// last-RECAP_RECENT selection (more than RECAP_RECENT -> only RECAP_RECENT summarised)
	{
		const total = RECAP_RECENT + 10;
		const many: ConversationMessage[] = [];
		for (let i = 0; i < total; i++) many.push(i === total - 2 ? user("LATE_USER") : asst(`m${i}`));
		const r = await buildAwaySummary(many, mock("ok"), "m");
		check("buildAwaySummary summarises only the last RECAP_RECENT", r?.messageCount === RECAP_RECENT);
		check("buildAwaySummary lastUser comes from the recent window", r?.lastUser === "LATE_USER");
	}

	// graceful nulls
	check("buildAwaySummary null on empty history", (await buildAwaySummary([], mock("x"), "m")) === null);
	check("buildAwaySummary null on empty model output", (await buildAwaySummary([user("x")], mock("   "), "m")) === null);

	// ── formatRecapCard (pure) — recap header + body ───────────────────────────
	{
		const card = formatRecapCard({ summary: "RECAP_BODY", lastUser: "DO_THE_THING", messageCount: 7 });
		check("formatRecapCard includes the summary body", card.includes("RECAP_BODY"));
		check("formatRecapCard has the ※ recap header", card.startsWith("※ recap:\n"));
		check("formatRecapCard puts the body on its own line", card.split("\n")[1] === "RECAP_BODY");
		check("formatRecapCard has no divider / quote / count chrome", !card.includes("──") && !card.includes("> ") && !/\(\d+\)/.test(card));
	}

	// ── /recap command wiring ───────────────────────────────────────────────────
	// Bare /recap (current session) still needs the TUI model path; headless is
	// honest. /recap closed is offline and works in headless too.
	{
		const reg = buildCommandRegistry();
		check("/recap registered", reg.has("recap"));
		const cctx: CommandContext = {
			cwd: "/tmp",
			sessionId: "smoke",
			sessionPath: "/tmp/smoke.jsonl",
			model: "deepseek-v4-pro",
			settings: {},
			toolNames: ["Read"],
			commands: [],
		};
		const p = parseSlashCommand("/recap");
		const r = await dispatchCommand(reg, p!.name, p!.args, p!.raw, cctx);
		check(
			"/recap bare headless is honest (mentions closed or TUI)",
			r.kind === "local" &&
				r.isError !== true &&
				(/headless|closed|TUI/i.test(r.content)),
		);
		const pClosed = parseSlashCommand("/recap closed");
		const rClosed = await dispatchCommand(
			reg,
			pClosed!.name,
			pClosed!.args,
			pClosed!.raw,
			cctx,
		);
		check(
			"/recap closed returns offline card (no error)",
			rClosed.kind === "local" &&
				rClosed.isError !== true &&
				/closed sessions|no prior sessions|offline/i.test(rClosed.content),
		);
	}

	console.error(`\nsmoke-recap: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
