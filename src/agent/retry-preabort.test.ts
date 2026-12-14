import { expect, test } from "bun:test";
import { withRetry } from "./retry.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { CompletionEvent, CompletionRequest } from "../types/core.ts";

const request: CompletionRequest = { model: "fixture", systemPrompt: "", messages: [], tools: [], maxTokens: 8 };

test("pre-aborted streaming requests neither construct a provider iterator nor announce an attempt", async () => {
 let calls = 0;
 let starts = 0;
 const provider: LLMProvider = {
  type: "custom", model: "fixture",
  complete() { calls++; return (async function* (): AsyncGenerator<CompletionEvent> { yield {type:"done"}; })(); },
  async completeSync() { calls++; return "unexpected"; },
  async healthCheck() { return true; }, async listModels() { return []; },
 };
 const controller = new AbortController(); controller.abort();
 const output: CompletionEvent[] = [];
 for await (const event of withRetry(provider, {onAttemptEvent:() => {starts++;}}).complete({...request, signal:controller.signal})) output.push(event);
 expect(calls).toBe(0); expect(starts).toBe(0);
 expect(output).toHaveLength(1); expect(output[0]).toMatchObject({type:"error", retryable:false});
});

test("pre-aborted synchronous requests never call the provider", async () => {
 let calls = 0;
 const provider: LLMProvider = {
  type:"custom", model:"fixture",
  async *complete(): AsyncGenerator<CompletionEvent> { calls++; yield {type:"done"}; },
  async completeSync() { calls++; return "unexpected"; },
  async healthCheck() {return true;}, async listModels() {return [];},
 };
 const controller = new AbortController(); const reason = new Error("cancelled by test"); controller.abort(reason);
 await expect(withRetry(provider).completeSync({...request, signal:controller.signal})).rejects.toBe(reason);
 expect(calls).toBe(0);
});
