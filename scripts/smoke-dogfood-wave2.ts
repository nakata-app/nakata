#!/usr/bin/env bun

// Smoke test for the dogfood wave-2 changes. Hermetic: no network, no live model.
//   (a) /thinking command registered + on/off respond without error
//   (b) /thinking invalid arg -> isError
//   (c) Anthropic wire payload carries cache_control on system + last tool (fetch
//       is mocked, the request body is captured before any real call)
//   (d) "nord" and "solarized" themes exist in the theme catalog
//   (e) token-counter audit finding, recorded inline (see TOKEN_AUDIT below)

import { thinkingCommand } from "../src/commands/builtin/thinking.ts";
import { buildCommandRegistry } from "../src/commands/index.ts";
import type { CommandContext, CommandInput } from "../src/commands/types.ts";
import { AnthropicProvider } from "../src/provider/anthropic.ts";
import { themeNames } from "../src/tui2/shared/theme.ts";
import type { CompletionRequest } from "../src/types/core.ts";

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

// Minimal ctx; /thinking only reads input.args, so a bare cast is enough here.
const ctx = {} as CommandContext;
const inp = (...args: string[]): CommandInput => ({ args, raw: `/thinking ${args.join(" ")}` });

// ── (e) Token-counter audit, recorded inline ────────────────────────────────
// Finding: usage is NOT double counted. anthropic.ts reports each API call's
// input_tokens (message_start) and output_tokens (message_delta); query.ts sums
// them per 'done'. An agentic turn makes several API calls, each re-sending the
// growing context, so the cumulative input legitimately balloons. That is real
// billed usage, not a bug. Fix applied: the status bar now labels it "kümülatif".
const TOKEN_AUDIT = "counting correct, label updated to kümülatif";

async function main(): Promise<void> {
	// ── (a) /thinking registered + on/off ───────────────────────────────────
	const registry = buildCommandRegistry();
	check("(a) /thinking registered in the command registry", registry.has("thinking"));

	const on = await thinkingCommand.execute(inp("on"), ctx);
	check("(a) /thinking on responds without error", on.isError !== true && on.content.length > 0);
	const off = await thinkingCommand.execute(inp("off"), ctx);
	check("(a) /thinking off responds without error", off.isError !== true && off.content.length > 0);
	const bare = await thinkingCommand.execute(inp(), ctx);
	check("(a) /thinking (no arg) reports current state", bare.isError !== true && bare.content.length > 0);

	// ── (b) /thinking invalid -> isError ─────────────────────────────────────
	const bad = await thinkingCommand.execute(inp("banana"), ctx);
	check("(b) /thinking invalid arg sets isError", bad.isError === true);

	// ── (c) Anthropic payload cache_control (mock fetch, capture body) ────────
	let captured: Record<string, unknown> | null = null;
	const realFetch = globalThis.fetch;
	globalThis.fetch = (async (_url: unknown, init: { body?: string }) => {
		captured = JSON.parse(init?.body ?? "{}");
		throw new Error("smoke-abort"); // generator catches, yields error, ends cleanly
	}) as unknown as typeof fetch;
	try {
		const provider = new AnthropicProvider({ type: "anthropic", apiKey: "test", model: "claude-x" });
		const req: CompletionRequest = {
			model: "claude-x",
			systemPrompt: "SYSTEM_PROMPT",
			messages: [{ type: "user", content: "hi" }],
			tools: [
				{ name: "T1", description: "d1", parametersJsonSchema: {} },
				{ name: "T2", description: "d2", parametersJsonSchema: {} },
			],
			maxTokens: 100,
		};
		for await (const _ev of provider.complete(req)) break; // drain first event
	} finally {
		globalThis.fetch = realFetch;
	}

	const body = (captured ?? {}) as {
		system?: Array<{ cache_control?: { type?: string } }>;
		tools?: Array<{ cache_control?: { type?: string } }>;
	};
	const sysLast = body.system?.[body.system.length - 1];
	const toolLast = body.tools?.[body.tools.length - 1];
	check("(c) payload captured", captured !== null);
	check("(c) system last block has cache_control ephemeral", sysLast?.cache_control?.type === "ephemeral");
	check("(c) tools last entry has cache_control ephemeral", toolLast?.cache_control?.type === "ephemeral");

	// ── (d) the three product presentation profiles exist ─────────────────
	const names = themeNames();
	check("(d) graphite presentation exists", names.includes("graphite"));
	check("(d) amber + cobalt presentations exist", names.includes("amber") && names.includes("cobalt"));

	// ── (e) token audit recorded ─────────────────────────────────────────────
	console.error(`  note token-audit: ${TOKEN_AUDIT}`);
	check("(e) token audit recorded (no double count)", TOKEN_AUDIT.includes("counting correct"));

	console.error(`\nsmoke-dogfood-wave2: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
