import { afterEach, describe, expect, test } from "bun:test";
import {
  clearToolUnsupportedCacheForTest,
  isToolsUnsupportedError,
  OpenAIProvider,
  parseTextToolMarkup,
} from "./openai.ts";
import type { CompletionEvent } from "../types/core.ts";

const originalFetch = globalThis.fetch;
afterEach(() => {
  (globalThis as any).fetch = originalFetch;
  clearToolUnsupportedCacheForTest();
});

describe("OpenAI-compatible textual tool markup fallback", () => {
  const allowed = new Set(["Bash", "Read"]);

  test("converts the malformed DeepSeek-style invoke block from the transcript", () => {
    const calls = parseTextToolMarkup(
      'Song\n<invoke name="Bash">\n<parameter name="command">cd /tmp &amp;&amp; echo "ok"</parameter>\n<parameter name="description">DeepSeek response parse</parameter>\n</invoke>',
      allowed,
    );
    expect(calls).not.toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls?.[0]).toMatchObject({
      name: "Bash",
      input: {
        command: 'cd /tmp && echo "ok"',
        description: "DeepSeek response parse",
      },
    });
  });

  test("rejects unknown tools instead of turning arbitrary markup into execution", () => {
    expect(parseTextToolMarkup(
      '<invoke name="DeleteEverything"><parameter name="path">/</parameter></invoke>',
      allowed,
    )).toBeNull();
  });

  test("keeps substantive prose containing invoke examples as ordinary text", () => {
    expect(parseTextToolMarkup(
      'Here is a long explanation of how an XML-like protocol could work.\n\n<invoke name="Bash"><parameter name="command">echo hi</parameter></invoke>',
      allowed,
    )).toBeNull();
  });

  test("rejects malformed or extra body content", () => {
    expect(parseTextToolMarkup(
      '<invoke name="Bash">run this<parameter name="command">echo hi</parameter></invoke>',
      allowed,
    )).toBeNull();
  });
});

describe("OpenAIProvider fallback when model does not support tools (local GGUF / Ollama 400)", () => {
  const dummyTools = [
    {
      name: "Bash",
      description: "Run bash command",
      parametersJsonSchema: { type: "object", properties: { command: { type: "string" } } },
    },
  ];

  test("isToolsUnsupportedError detects Ollama 400 'does not support tools'", () => {
    expect(
      isToolsUnsupportedError(
        new Error("400 hf.co/mradermacher/Huihui-Qwen3-8B-abliterated-v2-GGUF:Q4_K_M does not support tools"),
      ),
    ).toBe(true);
    expect(
      isToolsUnsupportedError(
        new Error("400 registry.ollama.ai/DeepHat/DeepHat-V1-7B:latest does not support tools"),
      ),
    ).toBe(true);
    expect(isToolsUnsupportedError(new Error("400 invalid temperature"))).toBe(false);
  });

  test("retries without tools on 400 'does not support tools' and remembers on subsequent turns", async () => {
    const bodies: Record<string, unknown>[] = [];
    (globalThis as any).fetch = async (_url: any, init?: any) => {
      const body = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
      bodies.push(body);
      if (body.tools) {
        return new Response(
          JSON.stringify({
            error: {
              message: `${String(body.model)} does not support tools`,
              type: "invalid_request_error",
            },
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        'data: {"choices":[{"delta":{"content":"Selam!"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };

    const modelId = "ollama/hf.co/mradermacher/Huihui-Qwen3-8B-abliterated-v2-GGUF:Q4_K_M";
    const provider = new OpenAIProvider({
      type: "ollama",
      model: modelId,
      apiKey: "ollama-local",
      baseUrl: "http://mock-ollama/v1",
    } as any);

    const events1: CompletionEvent[] = [];
    for await (const ev of provider.complete({
      model: modelId,
      systemPrompt: "You are nakata.",
      messages: [{ type: "user", content: "hey" }],
      tools: dummyTools as any,
      toolChoice: "auto",
      maxTokens: 128,
    } as any)) {
      events1.push(ev);
    }

    // First turn: 1st request sent tools (got 400), 2nd request omitted tools and succeeded.
    expect(bodies).toHaveLength(2);
    expect(bodies[0]?.tools).toBeDefined();
    expect(bodies[1]?.tools).toBeUndefined();
    expect(bodies[1]?.tool_choice).toBeUndefined();
    expect(events1.some((e) => e.type === "error")).toBe(false);
    expect(events1.filter((e) => e.type === "text").map((e) => e.content).join("")).toBe("Selam!");

    // Second turn: cached — goes straight out without tools (no wasted 400 round-trip).
    const events2: CompletionEvent[] = [];
    for await (const ev of provider.complete({
      model: modelId,
      systemPrompt: "You are nakata.",
      messages: [{ type: "user", content: "ikinci tur" }],
      tools: dummyTools as any,
      toolChoice: "auto",
      maxTokens: 128,
    } as any)) {
      events2.push(ev);
    }
    expect(bodies).toHaveLength(3);
    expect(bodies[2]?.tools).toBeUndefined();
    expect(events2.some((e) => e.type === "error")).toBe(false);
  });

  test("local Ollama daemon (localhost:11434) proactively compacts huge system prompt, strips dynamic user tail, and omits tools", async () => {
    const bodies: Record<string, unknown>[] = [];
    (globalThis as any).fetch = async (_url: any, init?: any) => {
      bodies.push(JSON.parse(init?.body ?? "{}") as Record<string, unknown>);
      return new Response(
        'data: {"choices":[{"delta":{"content":"Merhaba!"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };

    const modelId = "ollama/hf.co/Goekdeniz-Guelmez/Josiefied-Qwen3-4B-abliterated-v1-gguf:Q4_K_M";
    const provider = new OpenAIProvider({
      type: "ollama",
      model: modelId,
      apiKey: "ollama-local",
      baseUrl: "http://localhost:11434/v1",
    } as any);

    const events: CompletionEvent[] = [];
    for await (const ev of provider.complete({
      model: modelId,
      systemPrompt: "X".repeat(25_000),
      messages: [
        { type: "user", content: "find file" },
        {
          type: "assistant",
          content: "",
          toolCalls: [{ id: "tc1", name: "Bash", input: { command: "ls" } }],
        },
        { type: "tool_result", toolCallId: "tc1", toolName: "Bash", content: "a.txt" },
        {
          type: "user",
          content: "selam\n\n[dynamic task context]\n# Massive injected block\n\n[turn boundary]\nReply directly.",
        },
      ],
      tools: dummyTools as any,
      toolChoice: "auto",
      maxTokens: 128,
    } as any)) {
      events.push(ev);
    }

    expect(bodies).toHaveLength(1);
    const sent = bodies[0] as {
      tools?: unknown;
      messages: Array<{ role: string; content: unknown; tool_calls?: unknown }>;
    };
    expect(sent.tools).toBeUndefined();
    // No message carries raw tool role or tool_calls on local toolless wire
    expect(sent.messages.some((m) => m.role === "tool")).toBe(false);
    expect(sent.messages.some((m) => Boolean(m.tool_calls))).toBe(false);
    // Huge 25k system prompt compacted for local daemon
    const sysText = JSON.stringify(sent.messages[0]?.content ?? "");
    expect(sysText.length).toBeLessThan(500);
    // Injected dynamic tail stripped from user message
    const lastMsg = sent.messages[sent.messages.length - 1];
    expect(lastMsg?.content).toBe("selam");
  });

  test("strips leaked DeepSeek DSML control tags across SSE content & reasoning deltas", async () => {
    const sse = [
      'data: {"choices":[{"delta":{"reasoning_content":"Düşünce</｜DS"}}]}\n\n',
      'data: {"choices":[{"delta":{"reasoning_content":"ML｜ invoke>"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"Ana fix geçti; yeniden kuruyorum.</｜DS"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"ML｜ parameter>\\n</｜DSML｜ invoke>\\n</｜DSML｜ calls>"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    (globalThis as any).fetch = async () =>
      new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });

    const provider = new OpenAIProvider({
      type: "deepseek",
      model: "deepseek-v4.1-flash",
      apiKey: "test-dsml-key",
      baseUrl: "https://api.deepseek.com/v1",
    } as any);

    const events: CompletionEvent[] = [];
    for await (const ev of provider.complete({
      model: "deepseek-v4.1-flash",
      systemPrompt: "You are nakata.",
      messages: [{ type: "user", content: "durum ne" }],
      tools: dummyTools as any,
      toolChoice: "auto",
      maxTokens: 128,
    } as any)) {
      events.push(ev);
    }

    const text = events.filter((e) => e.type === "text").map((e) => e.content).join("");
    const thinking = events.filter((e) => e.type === "thinking").map((e) => e.content).join("");
    expect(text).toBe("Ana fix geçti; yeniden kuruyorum.");
    expect(thinking).toBe("Düşünce");
    expect(text).not.toContain("DSML");
    expect(thinking).not.toContain("DSML");
  });
});
