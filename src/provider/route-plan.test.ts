import { afterEach, expect, test } from "bun:test";
import { buildFallbackChainForTest, resolveProviderConfig } from "./index.ts";
const old = { ...process.env };
afterEach(() => { for (const k of Object.keys(process.env)) if (!(k in old)) delete process.env[k]; for (const [k,v] of Object.entries(old)) if (v !== undefined) process.env[k]=v; });
test("route plan freezes selected provider endpoint transport and credential source", () => {
  process.env.OPENROUTER_API_KEY="or-test";
  const c=resolveProviderConfig("x-ai/grok-4.6",{explicit:true});
  expect(c.route).toMatchObject({provider:"openrouter",endpoint:"https://openrouter.ai/api/v1",transport:"openai-chat",credentialSource:"env",explicit:true});
  expect(Object.isFrozen(c.route)).toBe(true);
});
test("explicit openai route cannot acquire an ollama fallback", () => {
  process.env.SVELKA_FALLBACK_MODELS="ollama/deepseek-v4-pro"; process.env.OLLAMA_API_KEY="ol-test";
  const c=resolveProviderConfig("gpt-5.4",{explicit:true});
  expect(c.route?.provider).toBe("openai");
  expect(c.route?.transport).toBe("openai-chat");
  expect(buildFallbackChainForTest(c).map(x=>x.route?.provider)).toEqual(["openai"]);
});
test("ollama namespace is frozen to ollama native route", () => {
  process.env.OLLAMA_API_KEY="ol-test";
  const c=resolveProviderConfig("ollama/deepseek-v4-pro",{explicit:true});
  expect(c.route).toMatchObject({provider:"ollama",endpoint:"https://ollama.com/v1",transport:"openai-chat",explicit:true});
});
