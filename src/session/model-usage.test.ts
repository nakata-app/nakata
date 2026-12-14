import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTokenActivity, rankedModels } from "./activity.ts";
import { resolveSessionPath } from "./store.ts";
import { addUsage, loadUsage } from "./usage.ts";

describe("measured model usage", () => {
  test("attributes only metered turns, persists them and ranks without guessing old turns", () => {
    const home = mkdtempSync(join(tmpdir(), "nakata-model-usage-"));
    const cwd = join(home, "workspace");
    const sessionId = "00000000-0000-4000-8000-000000000001";
    try {
      mkdirSync(cwd, { recursive: true });
      addUsage(cwd, sessionId, { input: 100, output: 50, model: "anthropic/opus" }, home);
      addUsage(cwd, sessionId, { input: 30, output: 20, model: "openai/gpt" }, home);
      addUsage(cwd, sessionId, { input: 50, output: 60, model: "anthropic/opus" }, home);
      addUsage(cwd, sessionId, { input: 7, output: 3 }, home);
      const session = loadUsage(cwd, sessionId, home);
      expect(session.turns).toBe(4);
      expect(session.modelTotals?.["anthropic/opus"]).toEqual({ turns: 2, tokens: 260 });
      expect(session.modelTotals?.["openai/gpt"]).toEqual({ turns: 1, tokens: 50 });
      const activity = loadTokenActivity(home);
      expect(rankedModels(activity).map((row) => row.model)).toEqual(["anthropic/opus", "openai/gpt"]);
      expect(activity.lifetime).toBe(320);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("legacy sidecars and invalid keys do not invent favorites or pollute prototypes", () => {
    const home = mkdtempSync(join(tmpdir(), "nakata-model-legacy-"));
    const cwd = join(home, "project");
    const sessionId = "00000000-0000-4000-8000-000000000002";
    try {
      mkdirSync(cwd, { recursive: true });
      const path = resolveSessionPath(cwd, sessionId, home).replace(/\.jsonl$/, ".usage.json");
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, JSON.stringify({ input: 20, output: 10, turns: 1,
        modelTotals: { ["__proto__"]: { turns: 50, tokens: 10000 }, valid: { turns: 2, tokens: -1 }, "safe-model": { turns: 1, tokens: 30 } } }));
      const usage = loadUsage(cwd, sessionId, home);
      expect(usage.modelTotals?.["safe-model"]).toEqual({ turns: 1, tokens: 30 });
      expect(usage.modelTotals?.["valid"]).toEqual({ turns: 2, tokens: 0 });
      expect(Object.hasOwn(usage.modelTotals ?? {}, "__proto__")).toBe(false);
      const activity = loadTokenActivity(home);
      expect(rankedModels(activity)[0]?.model).toBe("safe-model");
      expect(rankedModels({ models: new Map() })).toEqual([]);
      expect(rankedModels({ models: new Map([["z", { turns: 1, tokens: 3 }], ["a", { turns: 1, tokens: 3 }]]) }).map((row) => row.model)).toEqual(["a", "z"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
