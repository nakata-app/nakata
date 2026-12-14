import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EpisodeOutcome } from "../evolution/types.ts";
import {
  activeGuardrailsForInjection,
  generateGuardrails,
  recordFailure,
  recordGuardrailEvidence,
} from "./failure-memory.ts";

// The failure log is trimmed to a sliding window. This test writes many
// failures into a throwaway home and asserts only the most recent ones survive,
// so the append never degrades to unbounded O(n) idempotency re-reads.
function failedEpisode(episodeId: string): EpisodeOutcome {
  return {
    version: 1,
    episodeId,
    sessionId: "sess-window",
    repository: { cwdDigest: "d", initialHead: null, attestation: "a" },
    hashes: { model: "m", prompt: "p", toolSchema: "t" },
    toolTrace: [{ sequence: 1, name: "bash", inputHash: "in", resultHash: "out", isError: true, durationMs: 10 }],
    workspace: { beforeHash: "a", afterHash: "b" },
    mutations: [],
    checks: [{ name: "verify", status: "failed", required: true, durationMs: 10 }],
    stopReason: "failure",
    durationMs: 100,
    tokens: { input: 10, output: 4 },
    costUsd: 0.001,
    outcome: "FAILED",
    startedAt: new Date(0).toISOString(),
    finishedAt: new Date(1000).toISOString(),
  } as EpisodeOutcome;
}

describe("failure-memory sliding window", () => {
  test("keeps only the most recent 500 records and stays idempotent", () => {
    const dir = mkdtempSync(join(tmpdir(), "svelka-fm-test-"));
    const home = dir;
    const windowSize = 500; // must match the default in failure-memory.ts
    try {
      const ids: string[] = [];
      for (let i = 0; i < windowSize + 20; i++) {
        const ep = failedEpisode(`ep-${i}`);
        ids.push(ep.episodeId);
        expect(recordFailure({ home, episode: ep })).not.toBeNull();
      }
      const raw = readFileSync(join(home, ".svelka/failure-memory/failures.jsonl"), "utf8");
      const lines = raw.trim().split("\n").filter(Boolean);
      expect(lines.length).toBe(windowSize);

      // Oldest 20 trimmed; newest still present.
      const parsedFirst = JSON.parse(lines[0]) as { episodeId: string };
      expect(parsedFirst.episodeId).toBe(ids[20]);
      const parsedLast = JSON.parse(lines[lines.length - 1]) as { episodeId: string };
      expect(parsedLast.episodeId).toBe(ids[ids.length - 1]);

      // Idempotency holds for a kept record; re-record does not grow the log.
      expect(recordFailure({ home, episode: failedEpisode(ids[20]) })).toBeNull();
      const raw2 = readFileSync(join(home, ".svelka/failure-memory/failures.jsonl"), "utf8");
      expect(raw2.trim().split("\n").filter(Boolean).length).toBe(windowSize);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("corrupt failure history fails closed without overwriting evidence", () => {
    const home = mkdtempSync(join(tmpdir(), "svelka-fm-corrupt-"));
    try {
      const root = join(home, ".svelka", "failure-memory");
      mkdirSync(root, { recursive: true, mode: 0o700 });
      const failures = join(root, "failures.jsonl");
      writeFileSync(failures, '{"partial":', { mode: 0o600 });
      expect(() => recordFailure({ home, episode: failedEpisode("new") })).toThrow("corrupt");
      expect(readFileSync(failures, "utf8")).toBe('{"partial":');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("symlinked failure-memory root is refused", () => {
    const home = mkdtempSync(join(tmpdir(), "svelka-fm-symlink-"));
    const outside = mkdtempSync(join(tmpdir(), "svelka-fm-outside-"));
    try {
      mkdirSync(join(home, ".svelka"), { recursive: true, mode: 0o700 });
      symlinkSync(outside, join(home, ".svelka", "failure-memory"), "dir");
      expect(() => recordFailure({ home, episode: failedEpisode("symlink") })).toThrow("refuses symlink");
      expect(existsSync(join(outside, "failures.jsonl"))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("guardrails need three distinct evidence episodes before prompt injection", () => {
    const home = mkdtempSync(join(tmpdir(), "svelka-fm-guardrail-"));
    try {
      for (const id of ["pattern-1", "pattern-2", "pattern-3"]) {
        expect(recordFailure({ home, episode: failedEpisode(id) })).not.toBeNull();
      }
      const [guardrail] = generateGuardrails(home);
      expect(guardrail).toBeDefined();
      expect(guardrail!.verified).toBe(false);
      expect(activeGuardrailsForInjection(home)).toEqual([]);

      recordGuardrailEvidence({ home, guardrailId: guardrail!.id, episodeId: "evidence-1" });
      recordGuardrailEvidence({ home, guardrailId: guardrail!.id, episodeId: "evidence-1" });
      recordGuardrailEvidence({ home, guardrailId: guardrail!.id, episodeId: "evidence-1" });
      expect(activeGuardrailsForInjection(home)).toEqual([]);

      recordGuardrailEvidence({ home, guardrailId: guardrail!.id, episodeId: "evidence-2" });
      expect(activeGuardrailsForInjection(home)).toEqual([]);
      recordGuardrailEvidence({ home, guardrailId: guardrail!.id, episodeId: "evidence-3" });
      expect(activeGuardrailsForInjection(home)).toEqual([guardrail!.text]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});


function wrongToolEpisode(episodeId: string, names: string[]): EpisodeOutcome {
  const original = failedEpisode(episodeId);
  return {
    ...original,
    mutations: [{ path: "src/target.ts" }] as EpisodeOutcome["mutations"],
    toolTrace: names.map((name, i) => ({
      sequence: i + 1,
      name,
      inputHash: "in",
      resultHash: "out",
      isError: true,
      durationMs: 10,
    })),
    checks: ["z-check", "a-check", "z-check"].map((name) => ({
      name,
      status: "failed" as const,
      required: true,
      durationMs: 10,
    })),
  };
}

describe("failure-memory pattern identity and bounded guardrail log", () => {
  test("preserves a legacy verified guardrail across ordering changes and window eviction", () => {
    const home = mkdtempSync(join(tmpdir(), "svelka-fm-identity-"));
    const root = join(home, ".svelka", "failure-memory");
    const guardrailsFile = join(root, "guardrails.json");
    const patternsFile = join(root, "patterns.json");
    const failuresFile = join(root, "failures.jsonl");
    try {
      for (let i = 0; i < 3; i++) {
        recordFailure({ home, episode: wrongToolEpisode("a-" + i, ["bash"]) });
      }
      const [created] = generateGuardrails(home);
      expect(created).toBeDefined();

      // Simulate a pre-GEN-009 guardrail whose ID came from patternCounter.
      const oldPatternId = "pattern-wrong_tool-bash-0";
      const oldGuardrailId = "guardrail-" + oldPatternId;
      const oldGuardrails = JSON.parse(readFileSync(guardrailsFile, "utf8"));
      oldGuardrails[0].patternId = oldPatternId;
      oldGuardrails[0].id = oldGuardrailId;
      writeFileSync(guardrailsFile, JSON.stringify(oldGuardrails));
      const oldPatterns = JSON.parse(readFileSync(patternsFile, "utf8"));
      oldPatterns[0].id = oldPatternId;
      oldPatterns[0].guardrailId = oldGuardrailId;
      writeFileSync(patternsFile, JSON.stringify(oldPatterns));

      for (let i = 0; i < 3; i++) {
        recordGuardrailEvidence({ home, guardrailId: oldGuardrailId, episodeId: "ev-a-" + i });
      }

      // Another failure type comes first in the JSONL, changing map iteration order.
      for (let i = 0; i < 3; i++) {
        recordFailure({ home, episode: failedEpisode("b-" + i) });
      }
      const rows = readFileSync(failuresFile, "utf8").trim().split("\n");
      writeFileSync(failuresFile, [...rows.slice(3), ...rows.slice(0, 3)].join("\n") + "\n");
      const added = generateGuardrails(home);
      expect(added).toHaveLength(1);
      expect(added[0]!.patternId).not.toBe(oldPatternId);
      expect(generateGuardrails(home)).toEqual([]);

      let stored = JSON.parse(readFileSync(guardrailsFile, "utf8"));
      expect(stored).toHaveLength(2);
      expect(stored.filter((g: { id: string }) => g.id === oldGuardrailId)).toHaveLength(1);
      expect(stored.find((g: { id: string }) => g.id === oldGuardrailId)).toMatchObject({
        verified: true,
        evidenceCount: 3,
      });
      const currentPatterns = JSON.parse(readFileSync(patternsFile, "utf8"));
      expect(currentPatterns.find((p: { failureType: string }) => p.failureType === "wrong_tool"))
        .toMatchObject({ hasGuardrail: true, guardrailId: oldGuardrailId });

      // Drop A from the bounded snapshot, then rediscover it after the stored
      // patterns snapshot no longer contains A (legacy fallback still matches).
      const onlyB = readFileSync(failuresFile, "utf8").trim().split("\n")
        .filter((line) => JSON.parse(line).failureType === "incomplete");
      writeFileSync(failuresFile, onlyB.join("\n") + "\n");
      expect(generateGuardrails(home)).toEqual([]);
      for (let i = 0; i < 3; i++) {
        recordFailure({ home, episode: wrongToolEpisode("a-again-" + i, ["bash"]) });
      }
      expect(generateGuardrails(home)).toEqual([]);
      stored = JSON.parse(readFileSync(guardrailsFile, "utf8"));
      expect(stored).toHaveLength(2);
      expect(stored.find((g: { id: string }) => g.id === oldGuardrailId))
        .toMatchObject({ verified: true, evidenceCount: 3 });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("deduplicates tools and checks in recorded and historical failures", () => {
    const home = mkdtempSync(join(tmpdir(), "svelka-fm-tools-"));
    const failuresFile = join(home, ".svelka", "failure-memory", "failures.jsonl");
    try {
      for (const [i, tools] of [["Edit", "Edit"], ["Edit"], ["Edit"]].entries()) {
        const record = recordFailure({ home, episode: wrongToolEpisode("edit-" + i, tools) });
        expect(record?.tools).toEqual(["Edit"]);
        expect(record?.failedChecks).toEqual(["a-check", "z-check"]);
      }
      // Pre-upgrade JSONL can still contain duplicated and unsorted values.
      const rows = readFileSync(failuresFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      rows[0].tools = ["Edit", "Edit"];
      rows[0].failedChecks = ["z-check", "a-check", "z-check"];
      writeFileSync(failuresFile, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
      const [guardrail] = generateGuardrails(home);
      expect(guardrail).toBeDefined();
      expect(generateGuardrails(home)).toEqual([]);
      const patterns = JSON.parse(readFileSync(join(home, ".svelka", "failure-memory", "patterns.json"), "utf8"));
      expect(patterns).toHaveLength(1);
      expect(patterns[0]).toMatchObject({
        count: 3,
        failureType: "wrong_tool",
        commonTools: ["Edit"],
        commonChecks: ["a-check", "z-check"],
        hasGuardrail: true,
        guardrailId: guardrail!.id,
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("caps a legacy oversized evidence log at 1000 and deduplicates evicted episodes", () => {
    const home = mkdtempSync(join(tmpdir(), "svelka-fm-log-"));
    const root = join(home, ".svelka", "failure-memory");
    const logFile = join(root, "guardrail-log.jsonl");
    const guardrailsFile = join(root, "guardrails.json");
    try {
      for (let i = 0; i < 3; i++) {
        recordFailure({ home, episode: wrongToolEpisode("log-" + i, ["Edit"]) });
      }
      const [guardrail] = generateGuardrails(home);
      expect(guardrail).toBeDefined();
      recordGuardrailEvidence({ home, guardrailId: guardrail!.id, episodeId: "old-evidence" });

      // Model a pre-upgrade, unbounded journal without repeatedly writing it.
      const oversized = readFileSync(logFile, "utf8").trim().split("\n")
        .map((line) => JSON.parse(line));
      for (let i = 0; i < 1005; i++) {
        oversized.push({ action: "evidence", guardrailId: "unrelated", episodeId: "seed-" + i });
      }
      writeFileSync(logFile, oversized.map((row) => JSON.stringify(row)).join("\n") + "\n");
      recordGuardrailEvidence({ home, guardrailId: guardrail!.id, episodeId: "latest-evidence" });
      let bounded = readFileSync(logFile, "utf8").trim().split("\n");
      expect(bounded).toHaveLength(1000);
      expect(bounded.some((line) => JSON.parse(line).episodeId === "old-evidence")).toBe(false);

      recordGuardrailEvidence({ home, guardrailId: guardrail!.id, episodeId: "old-evidence" });
      recordGuardrailEvidence({ home, guardrailId: guardrail!.id, episodeId: "latest-evidence" });
      bounded = readFileSync(logFile, "utf8").trim().split("\n");
      expect(bounded).toHaveLength(1000);
      const stored = JSON.parse(readFileSync(guardrailsFile, "utf8"));
      expect(stored[0].evidenceCount).toBe(2);
      expect(stored[0].evidenceEpisodeIds).toEqual(["latest-evidence", "old-evidence"]);

      writeFileSync(logFile, "{\"partial\":");
      const before = readFileSync(guardrailsFile, "utf8");
      expect(() => recordGuardrailEvidence({
        home, guardrailId: guardrail!.id, episodeId: "fresh-after-corruption",
      })).toThrow("corrupt");
      expect(readFileSync(logFile, "utf8")).toBe("{\"partial\":");
      expect(readFileSync(guardrailsFile, "utf8")).toBe(before);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
