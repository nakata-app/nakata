#!/usr/bin/env bun
// Smoke test: the engine's thinking-token cap + timeout watchdog (engine.ts).
// Both abort the provider stream via an AbortController. Real providers catch
// that abort and surface it as an `error` EVENT (not a graceful stream end), so
// the engine must reclassify a watchdog-induced abort instead of letting it ride
// the normal error path (which would kill the turn with a misleading
// "Request was aborted." message). These checks pin that reclassification:
//   - pure thinking runaway  -> clear cap error (never a silent empty done)
//   - text before the spiral -> preserve partial text without claiming completion
//   - tool call before spiral-> salvage the call, execute it, keep looping
//   - zero-output hang        -> precise timeout error
//   - user Esc (opts.signal)  -> NOT reclassified, surfaces as the real abort
import { runAgent } from "../src/agent/engine.ts";
import type { LLMProvider } from "../src/provider/provider.ts";
import type { CompletionEvent, CompletionRequest } from "../src/types/core.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
}

const CHUNK = "x".repeat(400); // ~100 estimated tokens per thinking event

type Mode = "pure-think" | "text-then-think" | "tool-then-think" | "timeout" | "active-think";

function makeProvider(mode: Mode): LLMProvider {
	return {
		type: "openai" as const,
		model: "fake",
		async *complete(req: CompletionRequest): AsyncGenerator<CompletionEvent> {
			if (mode === "text-then-think") yield { type: "text", content: "partial answer." };
			if (mode === "tool-then-think")
				yield { type: "tool_call", toolCall: { id: "t1", name: "echo", input: {} } };
			if (mode === "active-think") {
				for (let i = 0; i < 6; i++) {
					await new Promise((r) => setTimeout(r, 30));
					yield { type: "thinking", content: "still reasoning" };
				}
				yield { type: "text", content: "finished" };
				yield { type: "done", stopReason: "stop", usage: { input: 5, output: 5, cacheHit: 0, cacheMiss: 0 } };
				return;
			}
			if (mode === "timeout") {
				// Emit nothing until the watchdog aborts (mimics a hung stream), then
				// surface the abort as an error event exactly like the real providers.
				while (!req.signal?.aborted) await new Promise((r) => setTimeout(r, 20));
				yield { type: "error", error: "Request was aborted." };
				return;
			}
			for (let i = 0; i < 1000; i++) {
				// Real provider behaviour on abort: the SDK throws, the provider's
				// catch turns it into an error event.
				if (req.signal?.aborted) { yield { type: "error", error: "Request was aborted." }; return; }
				yield { type: "thinking", content: CHUNK };
			}
			yield { type: "done", stopReason: "stop", usage: { input: 5, output: 5, cacheHit: 0, cacheMiss: 0 } };
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["fake"]; },
	};
}

interface Collected {
	thinking: number;
	text: string;
	toolCalls: number;
	toolResults: number;
	terminal: { type: string; error?: string; outcome?: string };
}

async function drive(mode: Mode, signal?: AbortSignal): Promise<Collected> {
	const c: Collected = { thinking: 0, text: "", toolCalls: 0, toolResults: 0, terminal: { type: "none" } };
	for await (const ev of runAgent({
		provider: makeProvider(mode),
		systemPrompt: "s",
		model: "fake",
		maxTokens: 100,
		tools: [],
		executeTool: async () => ({ content: "tool-ran" }),
		messages: [{ type: "user", content: "hi" }],
		maxTurns: 1,
		signal,
	})) {
		if (ev.type === "thinking") c.thinking++;
		else if (ev.type === "text") c.text += ev.content ?? "";
		else if (ev.type === "tool_call") c.toolCalls++;
		else if (ev.type === "tool_result") c.toolResults++;
		else c.terminal = { type: ev.type, error: ev.error, outcome: ev.outcome };
	}
	return c;
}

async function main(): Promise<void> {
	// ── pure thinking runaway -> clear cap error, not a silent empty done ──────
	{
		process.env.SVELKA_MAX_THINKING_TOKENS = "1000";
		const c = await drive("pure-think");
		check("runaway: cap fired (thinking events bounded)", c.thinking > 0 && c.thinking < 50);
		check("runaway: terminal is an error", c.terminal.type === "error");
		check("runaway: error names the thinking cap, not a raw abort",
			!!c.terminal.error && c.terminal.error.includes("thinking token cap") && !c.terminal.error.includes("Request was aborted"));
	}

	// ── text produced before the spiral remains partial, not completed ────────
	{
		process.env.SVELKA_MAX_THINKING_TOKENS = "1000";
		const c = await drive("text-then-think");
		check("salvage-text: keeps the text emitted before the cap", c.text === "partial answer.");
		check("salvage-text: partial answer is not reported as completed", c.terminal.type === "error" && c.terminal.outcome === "INCONCLUSIVE");
	}

	// ── tool call before the spiral -> salvaged + executed, loop continues ─────
	{
		process.env.SVELKA_MAX_THINKING_TOKENS = "1000";
		const c = await drive("tool-then-think");
		check("salvage-tool: keeps the tool call", c.toolCalls === 1);
		check("salvage-tool: executes the salvaged call", c.toolResults === 1);
	}

	// ── active extended thinking must not trip the inactivity watchdog ─────────
	{
		process.env.SVELKA_THINKING_TIMEOUT_MS = "60";
		process.env.SVELKA_MAX_THINKING_TOKENS = "999999";
		const c = await drive("active-think");
		check("active-thinking: periodic reasoning keeps attempt alive", c.text === "finished" && c.terminal.type !== "error");
		delete process.env.SVELKA_THINKING_TIMEOUT_MS;
		delete process.env.SVELKA_MAX_THINKING_TOKENS;
	}

	// ── zero-output hang -> precise timeout error (reaches real providers) ──────
	{
		delete process.env.SVELKA_MAX_THINKING_TOKENS;
		process.env.SVELKA_THINKING_TIMEOUT_MS = "100";
		const c = await drive("timeout");
		check("timeout: terminal is an error", c.terminal.type === "error");
		check("timeout: error says thinking timeout, not raw abort",
			!!c.terminal.error && c.terminal.error.includes("thinking timeout") && !c.terminal.error.includes("Request was aborted"));
		delete process.env.SVELKA_THINKING_TIMEOUT_MS;
	}

	// ── user Esc is NOT reclassified: a real abort surfaces unchanged ──────────
	{
		process.env.SVELKA_MAX_THINKING_TOKENS = "999999"; // cap never fires
		const ac = new AbortController();
		ac.abort(); // user already pressed Esc
		const c = await drive("pure-think", ac.signal);
		check("user-esc: surfaces the provider abort error (not reclassified)",
			c.terminal.type === "error" && !!c.terminal.error && c.terminal.error.includes("aborted"));
		delete process.env.SVELKA_MAX_THINKING_TOKENS;
	}

	console.error(`\nsmoke-engine-thinking: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
