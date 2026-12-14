import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EpisodeOutcome } from "../evolution/types.ts";
import {
  classifyStopReason,
  closeLessonLoop,
  consolidateLessons,
  createAgentLesson,
  deriveLessonFromEpisode,
  lessonHasCheckableClaim,
  lessonRollingRatio,
  lessonUtilityScore,
  listAgentLessons,
  recordLessonUse,
  suggestLessonsForEpisode,
  type AgentLessonRecord,
} from "./auto-lesson.ts";

function withHome(fn: (home: string) => void): void {
  const home = mkdtempSync(join(tmpdir(), "gen033-efficacy-"));
  try { fn(home); } finally { rmSync(home, { recursive: true, force: true }); }
}

function makeEpisode(
  outcome: EpisodeOutcome["outcome"],
  options: { tool?: string; check?: string; stopReason?: string } = {},
): EpisodeOutcome {
  return {
    version: 1,
    episodeId: "gen033-episode",
    sessionId: "gen033-session",
    repository: { cwdDigest: "repo", initialHead: "head", attestation: "git:head" },
    hashes: { model: "model", prompt: "prompt", toolSchema: "schema" },
    toolTrace: options.tool
      ? [{ sequence: 1, name: options.tool, inputHash: "i", resultHash: "r",
           isError: outcome !== "VERIFIED", durationMs: 1 }]
      : [],
    workspace: { beforeHash: "a", afterHash: outcome === "VERIFIED" ? "b" : "a" },
    mutations: outcome === "VERIFIED" ? [{ path: "src/a.ts", kind: "modified" }] : [],
    checks: options.check
      ? [{ name: options.check, status: outcome === "VERIFIED" ? "passed" : "failed",
           required: true, durationMs: 1 }]
      : [],
    stopReason: options.stopReason ?? (outcome === "VERIFIED" ? "stop" : "tool failed"),
    durationMs: 1,
    tokens: { input: 1, output: 1 },
    costUsd: 0,
    outcome,
    startedAt: "2026-11-21T00:00:00Z",
    finishedAt: "2026-11-21T00:00:01Z",
  };
}

function makeLesson(
  home: string,
  name: string,
  kind: "avoid" | "do" = "avoid",
  tags: string[] = ["tool:bash"],
  description = "Check parseRetryAfterMs() " + name,
): AgentLessonRecord {
  return createAgentLesson({
    home, name, kind, description, body: "Observed a concrete episode.",
    tags, provenance: {
      episodeId: "seed", outcome: kind === "do" ? "VERIFIED" : "FAILED",
      checks: [], failedTools: [],
    },
  }).record;
}

function uses(home: string, name: string, results: boolean[]): AgentLessonRecord {
  let record: AgentLessonRecord | undefined;
  for (const success of results) record = recordLessonUse({ home, name, success });
  return record!;
}

describe("GEN-033 immediate archival and rolling consolidation", () => {
  let passed = 0;
  afterAll(() => console.log("GEN-033 immediate/rolling archival: " + passed + "/4 (" +
    Math.round(passed / 4 * 100) + "%); same-episode harmful leak: 0 turns"));

  test("second failure is archived in the same closeLessonLoop call", () => withHome((home) => {
    makeLesson(home, "second-failure");
    uses(home, "second-failure", [false]);
    const closed = closeLessonLoop({
      home, episode: makeEpisode("FAILED", { tool: "bash" }),
      injectedLessonNames: ["second-failure"],
    });
    expect(closed.scored).toContain("second-failure");
    expect(closed.archived).toContain("second-failure");
    expect(listAgentLessons(home)).toHaveLength(0);
    passed++;
  }));

  test("rolling [T,T,F] -> [T,T,F,F] archives immediately", () => withHome((home) => {
    makeLesson(home, "rolling-crossing");
    uses(home, "rolling-crossing", [true, true, false]);
    const closed = closeLessonLoop({
      home, episode: makeEpisode("FAILED", { tool: "bash" }),
      injectedLessonNames: ["rolling-crossing"],
    });
    expect(closed.scored).toContain("rolling-crossing");
    expect(closed.archived).toContain("rolling-crossing");
    expect(listAgentLessons(home)).toHaveLength(0);
    passed++;
  }));

  test("direct consolidation archives lifetime-healthy recent regression", () => withHome((home) => {
    makeLesson(home, "recently-harmful");
    const record = uses(home, "recently-harmful", [
      ...Array<boolean>(10).fill(true), ...Array<boolean>(7).fill(false),
    ]);
    expect(record.successCount / record.useCount).toBeGreaterThan(0.5);
    expect(lessonRollingRatio(record)!).toBeLessThanOrEqual(0.5);
    const result = consolidateLessons(home);
    expect(result.archived).toContain("recently-harmful");
    expect(listAgentLessons(home)).toHaveLength(0);
    passed++;
  }));

  test("legacy utility 110 is exact; rolling penalty and pruning demote regressions", () => withHome((home) => {
    const now = Date.now();
    const base = { ...makeLesson(home, "fixture"), verified: true, successCount: 10,
      failureCount: 0, useCount: 10, lastUsedAt: new Date(now).toISOString(), recentUses: [] };
    expect(lessonUtilityScore(base, now)).toBe(110);
    const sliding = { ...base, recentUses: [true, true, false, false]
      .map((success) => ({ success, at: base.lastUsedAt })) };
    expect(lessonRollingRatio(sliding)).toBe(0.5);
    expect(lessonUtilityScore(sliding, now)).toBe(90);

    makeLesson(home, "healthy-choice");
    makeLesson(home, "failing-choice");
    uses(home, "healthy-choice", [true, true, true, true]);
    uses(home, "failing-choice", [
      ...Array<boolean>(10).fill(true), ...Array<boolean>(7).fill(false),
    ]);
    const result = consolidateLessons(home, { maxActiveLessons: 1 });
    expect(result.archived).toContain("failing-choice");
    expect(listAgentLessons(home).map((row) => row.name)).toEqual(["healthy-choice"]);
    passed++;
  }));
});

describe("GEN-033 case-insensitive compound attribution and utility suggestion", () => {
  let passed = 0;
  afterAll(() => console.log("GEN-033 tag attribution/retrieval: " + passed + "/6 (" +
    Math.round(passed / 6 * 100) + "%); utility Top-1: verified successful"));

  test("close loop attributes tool:Bash against tool:bash", () => withHome((home) => {
    makeLesson(home, "mixed-tool", "avoid", ["tool:Bash"]);
    const outcome = closeLessonLoop({ home, episode: makeEpisode("FAILED", { tool: "bash" }) });
    expect(outcome.scored).toEqual(["mixed-tool"]);
    expect(listAgentLessons(home)[0]!.useCount).toBe(1);
    passed++;
  }));

  test("close loop attributes check:Unit against check:unit", () => withHome((home) => {
    makeLesson(home, "mixed-check", "avoid", ["check:Unit"]);
    const outcome = closeLessonLoop({ home, episode: makeEpisode("FAILED", { check: "unit" }) });
    expect(outcome.scored).toEqual(["mixed-check"]);
    passed++;
  }));

  test("suggestions resolve both case-mismatched tool and check tags (2/2)", () => withHome((home) => {
    makeLesson(home, "upper-tool", "avoid", ["tool:Bash"]);
    makeLesson(home, "upper-check", "avoid", ["check:Unit"]);
    const rows = suggestLessonsForEpisode({
      home, episode: makeEpisode("FAILED", { tool: "bash", check: "unit" }),
    });
    expect(rows.map((row) => row.name).sort()).toEqual(["upper-check", "upper-tool"]);
    passed++;
  }));

  test("camel/Pascal and snake_case retain whole symbols and matching subtokens", () => withHome((home) => {
    const source = deriveLessonFromEpisode(
      makeEpisode("FAILED", { tool: "Bash" }), "Fix parseRetryAfterMs in SQLiteStore",
    );
    expect(source).not.toBeNull();
    for (const tag of ["topic:parseretryafterms", "topic:parse", "topic:retry",
      "topic:after", "topic:sqlite", "topic:store"]) expect(source!.tags).toContain(tag);
    createAgentLesson({ home, ...source! });
    const rows = suggestLessonsForEpisode({
      home, episode: makeEpisode("FAILED", { tool: "bash" }),
      taskContext: "Repair retry_after handling",
    });
    expect(rows[0]!.name).toBe(source!.name);
    passed++;
  }));

  test("verified 4/4 outranks unverified 5/8 despite lower useCount (Top-1)", () => withHome((home) => {
    makeLesson(home, "quality-first", "avoid", ["tool:Bash"], "Run parseRetryAfterMs()");
    makeLesson(home, "count-first", "avoid", ["tool:Bash"], "Consider the situation carefully");
    const better = uses(home, "quality-first", [true, true, true, true]);
    const worse = uses(home, "count-first", [true, true, true, true, true, false, false, false]);
    expect(better.verified).toBe(true);
    expect(worse.verified).toBe(false);
    expect(worse.useCount).toBe(8);
    const rows = suggestLessonsForEpisode({
      home, episode: makeEpisode("FAILED", { tool: "bash" }),
    });
    expect(rows.map((row) => row.name)).toEqual(["quality-first", "count-first"]);
    passed++;
  }));

  test("topics alone cannot override a mismatched concrete tool; topic-only works without one", () => withHome((home) => {
    makeLesson(home, "topic-only", "avoid", ["topic:retry"]);
    expect(suggestLessonsForEpisode({
      home, episode: makeEpisode("FAILED", { tool: "another" }), taskContext: "Fix retry",
    })).toHaveLength(0);
    expect(suggestLessonsForEpisode({
      home, episode: makeEpisode("FAILED", { stopReason: "stop" }), taskContext: "Fix retry",
    }).map((row) => row.name)).toEqual(["topic-only"]);
    passed++;
  }));
});

describe("GEN-033 new stop classes and checkable symbols", () => {
  let passed = 0;
  afterAll(() => console.log("GEN-033 stop-reason/checkable recall: " + passed + "/8 (" +
    Math.round(passed / 8 * 100) + "%)"));

  function assertAvoidReason(stop: string, expected: string, guidance: RegExp): void {
    expect(classifyStopReason(stop)).toBe(expected);
    const derived = deriveLessonFromEpisode(makeEpisode("FAILED", { stopReason: stop }));
    expect(derived?.kind).toBe("avoid");
    expect(derived?.tags).toContain("reason:" + expected);
    expect(derived?.body).toMatch(guidance);
  }

  test("503 Turkish provider overload produces actionable avoid", () => {
    assertAvoidReason("503 Model şu anda dolu", "provider_overload", /backoff/i); passed++;
  });
  test("529 and overloaded provider statuses", () => {
    assertAvoidReason("529 overloaded", "provider_overload", /capacity/i); passed++;
  });
  test("context_length_exceeded produces actionable avoid", () => {
    assertAvoidReason("context_length_exceeded", "context_overflow", /compact/i); passed++;
  });
  test("context window and long prompt variants", () => {
    for (const reason of ["context window", "prompt is too long", "too many tokens"]) {
      assertAvoidReason(reason, "context_overflow", /bounded prompt/i);
    }
    passed++;
  });
  test("reasoning loop detected produces actionable avoid", () => {
    assertAvoidReason("reasoning loop detected", "loop_detected", /change strategy/i); passed++;
  });
  test("continuation, doom and tool loop variants", () => {
    for (const reason of ["continuation loop", "doom loop", "tool loop"]) {
      assertAvoidReason(reason, "loop_detected", /repeated/i);
    }
    passed++;
  });
  test("camelCase, acronym PascalCase and calls are checkable", () => {
    for (const symbol of ["parseRetryAfterMs", "SQLiteStore", "LLMProvider",
      "runProviderAttempt()"]) {
      expect(lessonHasCheckableClaim("Repair " + symbol + " behavior")).toBe(true);
    }
    passed++;
  });
  test("ordinary capitalized prose is not a checkable code claim", () => {
    for (const prose of ["Slow down and think carefully", "Treat this as a signal",
      "Learned lesson"]) {
      expect(lessonHasCheckableClaim(prose)).toBe(false);
    }
    passed++;
  });
});
