import { describe, expect, test } from "bun:test";
import type { LLMProvider } from "../provider/provider.ts";
import { adaptiveModelFromProvider } from "./provider-adapter.ts";

function fake(output: string, seen: string[]): LLMProvider {
 return { type: "custom", model: "test", async *complete() {}, async completeSync(req) { seen.push(req.systemPrompt); return output; }, async healthCheck() { return true; }, async listModels() { return ["test"]; } };
}

function modelRecordingProvider(type: LLMProvider["type"], model: string, seenModels: string[]): LLMProvider {
 return { type, model, async *complete() {}, async completeSync(req) { seenModels.push(req.model); return "[]"; }, async healthCheck() { return true; }, async listModels() { return [model]; } };
}

describe("adaptive provider adapter", () => {
 test("preserves requested source in classifier contract", async () => { const seen: string[] = []; const model = adaptiveModelFromProvider(fake("[]", seen)); await model.infer({ source: "git_history", text: "diff" }); expect(seen[0]).toContain("source git_history"); expect(seen[0]).toContain("exactly git_history"); });
 test("unknown runtime source fails closed before making a provider request", async () => {
  const seen: string[] = [];
  const model = adaptiveModelFromProvider(fake("[]", seen));
  await expect(model.infer({ source: "untrusted" as never, text: "history" })).rejects.toThrow("source is invalid");
  expect(seen).toHaveLength(0);
 });
 test("non-string runtime input fails before making a provider request", async () => {
  const seen: string[] = [];
  const model = adaptiveModelFromProvider(fake("[]", seen));
  await expect(model.infer({ source: "historical_session", text: 42 as never })).rejects.toThrow("input must be text");
  expect(seen).toHaveLength(0);
 });
 test("buggy provider non-string output fails before JSON parsing", async () => {
  let calls = 0;
  const provider = fake("[]", []);
  provider.completeSync = (async () => { calls += 1; return { invalid: true } as never; }) as LLMProvider["completeSync"];
  const model = adaptiveModelFromProvider(provider);
  await expect(model.infer({ source: "historical_session", text: "history" })).rejects.toThrow("non-text output");
  expect(calls).toBe(1);
 });
 test("malformed JSON is retryable instead of becoming semantic empty output", async () => { const model = adaptiveModelFromProvider(fake("not-json", [])); await expect(model.infer({ source: "historical_session", text: "history" })).rejects.toThrow("invalid JSON"); });
 test("non-array JSON is retryable instead of becoming semantic empty output", async () => { const model = adaptiveModelFromProvider(fake('{"candidate":null}', [])); await expect(model.infer({ source: "historical_session", text: "history" })).rejects.toThrow("non-array JSON"); });
 test("markdown json fences are tolerated", async () => { const model = adaptiveModelFromProvider(fake("```json\n[]\n```", [])); expect(await model.infer({ source: "imported_session", text: "history" })).toEqual([]); });
 test("oversized provider input fails before making a provider request", async () => {
  const seen: string[] = [];
  const model = adaptiveModelFromProvider(fake("[]", seen));
  await expect(model.infer({ source: "historical_session", text: "x".repeat(70_000) })).rejects.toThrow("input is too large");
  expect(seen).toHaveLength(0);
 });
 test("oversized provider output fails before JSON parsing", async () => {
  const validLargeArray = `[${" ".repeat(70_000)}]`;
  const model = adaptiveModelFromProvider(fake(validLargeArray, []));
  await expect(model.infer({ source: "historical_session", text: "history" })).rejects.toThrow("response is too large");
 });
 test("foreign-provider small model falls back to the provider-bound model", async () => {
  const seenModels: string[] = [];
  const provider = modelRecordingProvider("anthropic", "claude-sonnet-4-6", seenModels);
  await adaptiveModelFromProvider(provider, "deepseek-v4.1-flash").infer({ source: "live_conversation", text: "user text" });
  expect(seenModels).toEqual(["claude-sonnet-4-6"]);
 });
 test("namespaced OpenAI-compatible providers preserve same-family utility models", async () => {
  const seenModels: string[] = [];
  const provider = modelRecordingProvider("openai", "ollama/glm-5.3", seenModels);
  await adaptiveModelFromProvider(provider, "ollama/deepseek-v4.1-flash").infer({ source: "live_conversation", text: "user text" });
  expect(seenModels).toEqual(["ollama/deepseek-v4.1-flash"]);
 });
 test("same-provider small model override is preserved", async () => {
  const seenModels: string[] = [];
  const provider = modelRecordingProvider("anthropic", "claude-sonnet-4-6", seenModels);
  await adaptiveModelFromProvider(provider, "claude-haiku-4-5",).infer({ source: "live_conversation", text: "user text" });
  expect(seenModels).toEqual(["claude-haiku-4-5"]);
 });
});
