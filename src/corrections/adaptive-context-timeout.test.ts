import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { learnFromProjectHistory } from "./project-runtime.ts";
import { learnFromSessions } from "./session-runtime.ts";

describe("adaptive context timeout", () => {
  test("project timeout aborts inference and leaves cursor retryable", async () => {
    const home = mkdtempSync(join(tmpdir(), "taste-project-timeout-"));
    let aborted = false;
    const input = {
      projectId: "project-timeout",
      sessionId: "session",
      commits: [{ sha: "a".repeat(40), subject: "prefer deterministic checks", files: ["src/a.ts"], diff: "+verify before completion" }],
    };
    const first = await learnFromProjectHistory({
      home,
      timeoutMs: 250,
      model: { infer: ({ signal }) => new Promise((resolve) => signal?.addEventListener("abort", () => { aborted = true; resolve([]); }, { once: true })) },
    }, input);
    expect(aborted).toBe(true);
    expect(first.processed).toBe(false);

    const retry = await learnFromProjectHistory({ home, model: { async infer() { return []; } } }, input);
    expect(retry.processed).toBe(true);
  });

  test("session timeout aborts inference and leaves cursor retryable", async () => {
    const home = mkdtempSync(join(tmpdir(), "taste-session-timeout-"));
    let aborted = false;
    const input = {
      identity: "history:project-timeout",
      sessionId: "current",
      projectId: "project-timeout",
      sessions: [{ id: "old", source: "historical_session" as const, text: "Prefer deterministic checks before completion." }],
    };
    const first = await learnFromSessions({
      home,
      timeoutMs: 250,
      model: { infer: ({ signal }) => new Promise((resolve) => signal?.addEventListener("abort", () => { aborted = true; resolve([]); }, { once: true })) },
    }, input);
    expect(aborted).toBe(true);
    expect(first.processed).toBe(false);

    const retry = await learnFromSessions({ home, model: { async infer() { return []; } } }, input);
    expect(retry.processed).toBe(true);
  });
});
