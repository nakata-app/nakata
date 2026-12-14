import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AdaptiveTasteModel } from "./adaptive-runtime.ts";
import { learnFromProjectHistory } from "./project-runtime.ts";
import { learnFromSessions } from "./session-runtime.ts";

function redirectedCursorHome(): string {
  const home = mkdtempSync(join(tmpdir(), "taste-runtime-prep-failure-"));
  const corrections = join(home, ".svelka", "corrections");
  const outside = join(home, "outside-cursors.json");
  mkdirSync(corrections, { recursive: true });
  writeFileSync(outside, JSON.stringify({ version: 1, cursors: {} }));
  symlinkSync(outside, join(corrections, "adaptive-cursors.json"));
  return home;
}

function countingModel(counter: { calls: number }): AdaptiveTasteModel {
  return {
    async infer() {
      counter.calls += 1;
      return [];
    },
  };
}

test("session runtime isolates cursor preparation failure before provider inference", async () => {
  const home = redirectedCursorHome();
  const counter = { calls: 0 };
  const result = await learnFromSessions(
    { home, model: countingModel(counter) },
    {
      identity: "historical:project-a",
      sessionId: "current",
      projectId: "project-a",
      sessions: [{ id: "history-1", source: "historical_session", text: "Prefer reviewable changes.", projectId: "project-a" }],
    },
  );

  expect(counter.calls).toBe(0);
  expect(result.processed).toBe(false);
  expect(result.error).toContain("refuses symlink");
});

test("git runtime isolates cursor preparation failure before provider inference", async () => {
  const home = redirectedCursorHome();
  const counter = { calls: 0 };
  const result = await learnFromProjectHistory(
    { home, model: countingModel(counter) },
    {
      projectId: "project-b",
      sessionId: "current",
      commits: [{ sha: "a".repeat(40), subject: "tighten review", files: ["src/a.ts"], diff: "+const reviewable = true;" }],
    },
  );

  expect(counter.calls).toBe(0);
  expect(result.processed).toBe(false);
  expect(result.error).toContain("refuses symlink");
});
