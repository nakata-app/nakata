import { afterEach, describe, expect, test } from "bun:test";
import { AnthropicProvider } from "./anthropic.ts";
import type { CompletionRequest } from "../types/core.ts";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

async function captureBody(model: string, effort: CompletionRequest["reasoningEffort"], options: { temperature?: number; baseUrl?: string } = {}) {
  let body: Record<string, unknown> | undefined;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response("data: {\"type\":\"message_stop\"}\n\n", { status: 200 });
  }) as typeof fetch;
  const provider = new AnthropicProvider({
    type: options.baseUrl ? "minimax" : "anthropic",
    model, apiKey: "test-placeholder-not-real", baseUrl: options.baseUrl ?? "https://api.anthropic.com",
    reasoningEffort: effort,
  });
  const request: CompletionRequest = {
    model, systemPrompt: "Test system", messages: [{ type: "user", content: "Selam" }],
    tools: [], maxTokens: 8192, temperature: options.temperature,
  };
  const events = [];
  for await (const event of provider.complete(request)) events.push(event.type);
  expect(events).not.toContain("error");
  expect(body).toBeDefined();
  return body!;
}

describe("Anthropic modern adaptive thinking wire", () => {
  test("Haiku 5.5 medium sends adaptive + output_config, never enabled or temperature", async () => {
    const body = await captureBody("claude-haiku-5-5", "medium", { temperature: 0.3 });
    expect(body.thinking).toEqual({ type: "adaptive" });
    expect(body.output_config).toEqual({ effort: "medium" });
    expect(body).not.toHaveProperty("temperature");
  });
  test("Sonnet 5 high and Opus 4.8 xhigh use adaptive", async () => {
    for (const [model, effort] of [["claude-sonnet-5", "high"], ["claude-opus-4-8", "xhigh"]] as const) {
      const body = await captureBody(model, effort);
      expect(body.thinking).toEqual({ type: "adaptive" });
      expect(body.output_config).toEqual({ effort });
    }
  });
  test("ultracode effort maps to the supported max value", async () => {
    const body = await captureBody("claude-haiku-5-5", "ultracode");
    expect(body.output_config).toEqual({ effort: "max" });
  });
  test("Haiku 4.5 continues to use legacy thinking budgets", async () => {
    const body = await captureBody("claude-haiku-4-5-20251001", "medium");
    expect(body.thinking).toEqual({ type: "enabled", budget_tokens: 5000 });
    expect(body).not.toHaveProperty("output_config");
  });
  test("MiniMax compatible endpoints do not receive Anthropic native thinking options", async () => {
    const body = await captureBody("MiniMax-M3", "medium", { baseUrl: "https://api.minimax.io/anthropic" });
    expect(body).not.toHaveProperty("thinking");
    expect(body).not.toHaveProperty("output_config");
  });
});
