// Proof that a provider stream which emits NOTHING for the stall window is
// reaped: runAgent must surface a precise "stream stalled" error instead of
// freezing forever (seen in production: open socket, 3.3MB unacked send-q,
// zero recv, 40+ min frozen TUI). Also proves a slow-but-alive stream (long
// inter-event gaps with real deltas) is never reaped.
import { describe, expect, it } from "bun:test";
import { runAgent, type EngineEvent, withStallGuard } from "./engine.ts";
import type { CompletionEvent } from "../types/core.ts";
import type { LLMProvider } from "../provider/provider.ts";

function silentProvider(): LLMProvider {
	return {
		type: "openai" as never,
		model: "mock",
		async *complete(): AsyncGenerator<CompletionEvent> {
			// Never yields: a hung socket. The loop would wait forever without a guard.
			await new Promise((r) => setTimeout(r, 5_000));
			yield { type: "done", stopReason: "stop" };
		},
		async completeSync() {
			return "";
		},
		async healthCheck() {
			return true;
		},
		async listModels() {
			return ["mock"];
		},
	};
}

describe("stream stall guard", () => {
	it("withStallGuard trips on a silent source", async () => {
		let stalled = 0;
		const slow = (async function* () {
			await new Promise((r) => setTimeout(r, 500));
			yield 1;
		})();
		const collected: number[] = [];
		for await (const v of withStallGuard(slow, 50, () => stalled++)) {
			collected.push(v);
		}
		expect(stalled).toBe(1);
		expect(collected.length).toBe(0); // guarded source emits nothing first
	});

	it("withStallGuard passes a slow-but-alive source through untouched", async () => {
		let stalled = 0;
		const slow = (async function* () {
			await new Promise((r) => setTimeout(r, 30));
			yield 1;
			await new Promise((r) => setTimeout(r, 30));
			yield 2;
		})();
		const collected: number[] = [];
		for await (const v of withStallGuard(slow, 100, () => stalled++)) {
			collected.push(v);
		}
		expect(stalled).toBe(0);
		expect(collected).toEqual([1, 2]);
	});

	it("runAgent surfaces 'stream stalled' instead of hanging on a silent provider", async () => {
		const prev = process.env.SVELKA_STREAM_STALL_TIMEOUT_MS;
		process.env.SVELKA_STREAM_STALL_TIMEOUT_MS = "150";
		try {
			const events: EngineEvent[] = [];
			for await (const ev of runAgent({
				provider: silentProvider(),
				systemPrompt: "",
				model: "mock",
				maxTokens: 1024,
				tools: [],
				executeTool: async () => ({ content: "ok" }),
				messages: [{ type: "user", content: "do something" }],
				maxTurns: 2,
			})) {
				events.push(ev);
			}
			const err = events.find((e) => e.type === "error");
			expect(err?.type).toBe("error");
			if (err && err.type === "error") {
				expect(err.error).toContain("stream stalled");
			}
		} finally {
			if (prev === undefined) delete process.env.SVELKA_STREAM_STALL_TIMEOUT_MS;
			else process.env.SVELKA_STREAM_STALL_TIMEOUT_MS = prev;
		}
	});

	it("runAgent surfaces an error when the stream ends after reasoning with no stop reason", async () => {
		// The "model thought then silently stopped" failure: the provider yields
		// thinking, then closes the stream WITHOUT a `done` event (no stopReason,
		// no text, no tool call). The engine must surface a precise error instead
		// of treating it as a normal empty turn and returning silently.
		const provider: LLMProvider = {
			type: "openai" as never,
			model: "mock",
			async *complete(): AsyncGenerator<CompletionEvent> {
				yield { type: "thinking", content: "let me think about this" };
				// Stream ends here: no done, no text, no tool call.
			},
			async completeSync() { return ""; },
			async healthCheck() { return true; },
			async listModels() { return ["mock"]; },
		};
		const events: EngineEvent[] = [];
		for await (const ev of runAgent({
			provider,
			systemPrompt: "",
			model: "mock",
			maxTokens: 1024,
			tools: [],
			executeTool: async () => ({ content: "ok" }),
			messages: [{ type: "user", content: "do something" }],
			maxTurns: 2,
		})) {
			events.push(ev);
		}
		const err = events.find((e) => e.type === "error");
		expect(err?.type).toBe("error");
		if (err && err.type === "error") {
			expect(err.error).toContain("without a stop reason");
		}
	});

	it("forwards safe provider failure identity to the engine boundary", async () => {
		const provider: LLMProvider = {
			type: "deepseek",
			model: "deepseek-v4-pro",
			async *complete() {
				yield {
					type: "error" as const,
					error: "404 status code (no body)",
					providerFailure: {
						provider: "deepseek",
						model: "deepseek-v4-pro",
						endpoint: "https://api.deepseek.com/v1",
						route: "/chat/completions",
						status: 404,
						retryable: false,
					},
				};
			},
			async completeSync() { return ""; },
			async healthCheck() { return true; },
			async listModels() { return ["deepseek-v4-pro"]; },
		};
		const events: EngineEvent[] = [];
		for await (const event of runAgent({
			provider, systemPrompt: "", model: provider.model, maxTokens: 1, tools: [],
			executeTool: async () => ({ content: "" }), messages: [{ type: "user", content: "x" }],
		})) events.push(event);
		expect(events.find((event) => event.type === "error")?.providerFailure).toEqual({
			provider: "deepseek", model: "deepseek-v4-pro", endpoint: "https://api.deepseek.com/v1",
			route: "/chat/completions", status: 404, retryable: false,
		});
	});

	it("keeps post-tool reasoning private and leaves missing final answers INCONCLUSIVE", async () => {
		// A reasoning model (deepseek-v4-flash-0731) can place its post-tool final
		// answer in the thinking channel, leaving `content` empty. The engine must
		// NOT re-emit that reasoning as white assistant text (the "düşünce beyaz
		// textle yazılıyor" bug), and must NOT declare the turn dead with the
		// "session preserved" fallback: tools running does not prove completion.
		let turn = 0;
		const provider: LLMProvider = {
			type: "ollama",
			model: "deepseek-v4-flash-0731",
			async *complete(): AsyncGenerator<CompletionEvent> {
				turn++;
				if (turn === 1) {
					// First turn: call a tool, no prose.
					yield {
						type: "tool_call",
						toolCall: { id: "t1", name: "Read", input: { file_path: "/x" } },
					};
					yield { type: "done", stopReason: "tool_calls" };
				} else {
					// Second turn: answer lands in the thinking channel only.
					yield { type: "thinking", content: "Dosyayı okudum, içerik şu." };
					yield { type: "done", stopReason: "stop" };
				}
			},
			async completeSync() { return ""; },
			async healthCheck() { return true; },
			async listModels() { return ["deepseek-v4-flash-0731"]; },
		};
		const events: EngineEvent[] = [];
		for await (const event of runAgent({
			provider, systemPrompt: "", model: provider.model, maxTokens: 1, tools: [],
			executeTool: async () => ({ content: "file contents" }),
			messages: [{ type: "user", content: "read the file" }],
		})) events.push(event);

		const texts = events.filter((e) => e.type === "text").map((e) => e.content);
		// Reasoning must NOT surface as white assistant text.
		expect(texts.join("")).not.toContain("Dosyayı okudum");
		// The fallback must NOT fire: no "session preserved" text.
		expect(texts.join("")).not.toContain("oturum korundu");
		// The reasoning itself is still delivered on the thinking channel.
		const thinking = events.filter((e) => e.type === "thinking").map((e) => e.content);
		expect(thinking.join("")).toContain("Dosyayı okudum");
		// No final answer was produced, so completion remains unconfirmed.
		const error = events.find((e) => e.type === "error");
		expect(error?.outcome).toBe("INCONCLUSIVE");
	});
});


it("runAgent recovers from a provider reasoning loop instead of terminalizing the turn", async () => {
  let calls = 0;
  const repeated =
    "I keep reconsidering the exact same routing decision without adding evidence or taking action, so this intentionally models a stuck provider reasoning loop. " +
    "x".repeat(430) + ".";
  const provider: LLMProvider = {
    type: "openai" as never, model: "mock",
    async *complete(): AsyncGenerator<CompletionEvent> {
      calls++;
      if (calls === 1) {
        for (let i = 0; i < 4; i++) yield { type: "thinking", content: repeated };
        yield { type: "done", stopReason: "stop" };
        return;
      }
      yield { type: "text", content: "recovered answer" };
      yield { type: "done", stopReason: "stop" };
    },
    async completeSync() { return ""; }, async healthCheck() { return true; }, async listModels() { return ["mock"]; },
  };
  const events: EngineEvent[] = [];
  for await (const ev of runAgent({
    provider, systemPrompt: "", model: "mock", maxTokens: 4096, tools: [],
    executeTool: async () => ({ content: "ok" }),
    messages: [{ type: "user", content: "continue" }], maxTurns: 4,
  })) events.push(ev);
  expect(calls).toBe(2);
  expect(events.some((e) => e.type === "error" && (e.error ?? "").includes("reasoning loop detected"))).toBe(false);
  expect(events.some((e) => e.type === "text" && (e.content ?? "").includes("recovered answer"))).toBe(true);
});

it("runAgent retries a stalled provider stream instead of terminalizing the turn", async () => {
  // A hung socket is a transport fault, not task failure: the first attempt
  // emits nothing and stalls, the retry answers normally.
  const prev = process.env.SVELKA_STREAM_STALL_TIMEOUT_MS;
  process.env.SVELKA_STREAM_STALL_TIMEOUT_MS = "80";
  let calls = 0;
  const provider: LLMProvider = {
    type: "openai" as never, model: "mock",
    async *complete(): AsyncGenerator<CompletionEvent> {
      calls++;
      if (calls === 1) {
        await new Promise((r) => setTimeout(r, 5_000));
        yield { type: "done", stopReason: "stop" };
        return;
      }
      yield { type: "text", content: "recovered after stall" };
      yield { type: "done", stopReason: "stop" };
    },
    async completeSync() { return ""; }, async healthCheck() { return true; }, async listModels() { return ["mock"]; },
  };
  try {
    const events: EngineEvent[] = [];
    for await (const ev of runAgent({
      provider, systemPrompt: "", model: "mock", maxTokens: 1024, tools: [],
      executeTool: async () => ({ content: "ok" }),
      messages: [{ type: "user", content: "continue" }], maxTurns: 2,
    })) events.push(ev);
    expect(calls).toBe(2);
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(events.some((e) => e.type === "text" && (e.content ?? "").includes("recovered after stall"))).toBe(true);
  } finally {
    if (prev === undefined) delete process.env.SVELKA_STREAM_STALL_TIMEOUT_MS; else process.env.SVELKA_STREAM_STALL_TIMEOUT_MS = prev;
  }
});

it("runAgent lets an active reasoning phase outlive the generic stream-stall window", async () => {
  const prev = process.env.SVELKA_STREAM_STALL_TIMEOUT_MS;
  process.env.SVELKA_STREAM_STALL_TIMEOUT_MS = "50";
  const provider: LLMProvider = {
    type: "openai" as never, model: "mock",
    async *complete(): AsyncGenerator<CompletionEvent> {
      yield { type: "thinking", content: "reasoning started" };
      await new Promise((r) => setTimeout(r, 120));
      yield { type: "thinking", content: "reasoning continued" };
      yield { type: "text", content: "done" };
      yield { type: "done", stopReason: "stop" };
    },
    async completeSync() { return ""; }, async healthCheck() { return true; }, async listModels() { return ["mock"]; },
  };
  try {
    const events: EngineEvent[] = [];
    for await (const ev of runAgent({ provider, systemPrompt: "", model: "mock", maxTokens: 1024, tools: [], executeTool: async () => ({ content: "ok" }), messages: [{ type: "user", content: "continue" }], maxTurns: 2 })) events.push(ev);
    expect(events.some((e) => e.type === "error" && (e.error ?? "").includes("stream stalled"))).toBe(false);
    expect(events.some((e) => e.type === "text" && (e.content ?? "").includes("done"))).toBe(true);
  } finally {
    if (prev === undefined) delete process.env.SVELKA_STREAM_STALL_TIMEOUT_MS; else process.env.SVELKA_STREAM_STALL_TIMEOUT_MS = prev;
  }
});
