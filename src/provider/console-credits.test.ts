import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveApiKeys, resolveProviderConfig } from "./index.ts";
import { modelCatalog, modelCatalogDisplayName } from "./model-catalog.ts";
import { lookupModelPrice, estimateModelCost } from "../cost-router/pricing.ts";

const vars = [
  "HOME", "SVELKA_RUNTIME_HOME", "SVELKA_PROFILE", "SVELKA_GATEWAY_BASE_URL",
  "SVELKA_PROVIDER_KEY", "SVELKA_PROVIDER_KEYS", "OPENAI_BASE_URL", "ANTHROPIC_BASE_URL",
  "ANTHROPIC_API_KEY", "ANTHROPIC_API_KEYS", "SVELKA_PROVIDER",
] as const;
const previous = new Map<string, string | undefined>();
let home = "";
let keyFile = "";
const sampleKey = "sk-ant-unit-test-placeholder-not-real";

describe("local Claude Console API credit model", () => {
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "nakata-console-credit-test-"));
    for (const name of vars) {
      previous.set(name, process.env[name]);
      delete process.env[name];
    }
    process.env.HOME = home;
    const dir = join(home, ".config", "nakata");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    keyFile = join(dir, "credits.key");
    writeFileSync(keyFile, sampleKey, { mode: 0o600 });
  });
  afterEach(() => {
    for (const name of vars) {
      const value = previous.get(name);
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    previous.clear();
    rmSync(home, { recursive: true, force: true });
  });

  test("lists Haiku 5.5 as Anthropic API, distinct from OAuth", () => {
    expect(modelCatalog()).toContain("claude-haiku-5-5");
    expect(lookupModelPrice("claude-haiku-5-5")?.input).toBe(0.10);
    expect(estimateModelCost("claude-haiku-5-5", 1000, 1000)).toBeGreaterThan(0);
    expect(modelCatalogDisplayName("claude-haiku-5-5")).toContain("API / Console");
    expect(resolveProviderConfig("claude-haiku-5-5", { explicit: true }).type).toBe("anthropic");
    expect(resolveProviderConfig("claude-code/claude-haiku-5-5", { explicit: true }).type).toBe("oauth");
  });
  test("uses restrictive local credit key for direct Anthropic only", () => {
    expect(resolveApiKeys("anthropic").includes(sampleKey)).toBe(true);
    expect(resolveApiKeys("openai").includes(sampleKey)).toBe(false);
    expect(resolveProviderConfig("claude-haiku-5-5", { explicit: true }).baseUrl).toBe("https://api.anthropic.com");
  });
  test("rejects world-readable credentials and isolates active profiles", () => {
    chmodSync(keyFile, 0o644);
    expect(resolveApiKeys("anthropic").includes(sampleKey)).toBe(false);
    chmodSync(keyFile, 0o600);
    process.env.SVELKA_PROFILE = "test-profile";
    expect(resolveApiKeys("anthropic").includes(sampleKey)).toBe(false);
  });
  test("an explicit gateway never sends the Console API credential", () => {
    process.env.SVELKA_GATEWAY_BASE_URL = "https://gateway.example/v1";
    expect(resolveApiKeys("anthropic").includes(sampleKey)).toBe(false);
  });
});
