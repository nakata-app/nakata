import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EpisodeOutcome } from "../evolution/types.ts";
import type { AgentLessonRecord } from "./auto-lesson.ts";
import { diagnoseFailure, type FailureClass, type RepairStrategy } from "./self-repair.ts";
import { freshContextCritic, regressionGate } from "./regression-guard.ts";
import { darwinRulesForInjection } from "./darwin-rules.ts";
import { learnedGuidanceSection, runSelfImprovingPipeline } from "./integration.ts";

const homes: string[] = [];
const home = () => {
  const h = mkdtempSync(join(tmpdir(), "gen041-"));
  homes.push(h);
  return h;
};
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});
function episode(overrides: Partial<EpisodeOutcome> = {}): EpisodeOutcome {
  return {
    version: 1, episodeId: "ep041", sessionId: "session",
    repository: { cwdDigest: "repo", initialHead: null, attestation: "test" },
    hashes: { model: "m", prompt: "p", toolSchema: "t" },
    toolTrace: [], workspace: { beforeHash: "same", afterHash: "same" },
    mutations: [], checks: [], stopReason: "stop", outcome: "FAILED",
    durationMs: 1, tokens: { input: 1, output: 1 }, costUsd: 0,
    startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:00:01.000Z",
    ...overrides,
  };
}
function lesson(overrides: Partial<AgentLessonRecord> = {}): AgentLessonRecord {
  return {
    name: "gen041", kind: "do", description: "Use verified evidence.",
    body: "Check current results.",
    createdAt: "2026-01-01T00:00:00.000Z", lastUsedAt: "2026-01-01T00:00:00.000Z",
    useCount: 4, successCount: 4, failureCount: 0,
    recentUses: [{ success: true, at: "2026-01-01T00:00:00.000Z" }],
    provenance: { episodeId: "source", outcome: "VERIFIED", checks: ["verify"], failedTools: [] },
    tags: ["tool:Read", "check:verify"], verified: true,
    injectionCount: 1, lastInjectedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}
const check = (status: "failed" | "passed") =>
  ({ name: "verify", status, required: true, durationMs: 1 });
const mutation = { path: "src/a.ts", kind: "modified" as const };
const holdout = () => episode({ episodeId: "holdout", outcome: "VERIFIED", checks: [check("passed")] });
function seedRules(h: string, rules: Array<{
  text: string; state?: "approved" | "candidate"; pinned?: boolean;
  n?: number; hotfixRate?: number;
}>) {
  const dir = join(h, ".svelka", "darwin");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "rules.json"), JSON.stringify({
    rules: rules.map((r, i) => ({
      id: "r" + i, text: r.text, state: r.state ?? "approved", pinned: r.pinned ?? false,
      evidence: { n: r.n ?? 12, hotfixRate: r.hotfixRate ?? 0.59, medianTTFF: 1 },
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    })),
  }));
}

test("GEN-041 failure diagnosis: 7/7 = 100%", () => {
  const cases: Array<{ name: string; ep: EpisodeOutcome; failureClass: FailureClass; strategy: RepairStrategy; retriable?: boolean; signal?: string }> = [
    { name: "503 overloaded", ep: episode({ stopReason: "503 Service Unavailable / model overloaded" }),
      failureClass: "provider_error", strategy: "switch_provider" },
    { name: "429 rate limit", ep: episode({ stopReason: "429 rate limit (retry in 15s)" }),
      failureClass: "provider_error", strategy: "retry_with_backoff" },
    { name: "permission blocked", ep: episode({
      outcome: "BLOCKED", stopReason: "Permission denied: EACCES writing /etc/hosts",
    }), failureClass: "permission_denied", strategy: "escalate_to_user", retriable: false },
    { name: "changed files + failed check", ep: episode({
      checks: [check("failed")], mutations: [mutation],
    }), failureClass: "regression", strategy: "revert_and_retry" },
    { name: "no changes + failed check", ep: episode({
      checks: [check("failed")],
    }), failureClass: "incomplete_work", strategy: "accept_and_continue" },
    { name: "context overflow with mutations", ep: episode({
      stopReason: "maximum context length exceeded", mutations: [mutation],
    }), failureClass: "incomplete_work", strategy: "narrow_scope", signal: "Context overflow" },
    { name: "doom loop with mutations", ep: episode({
      stopReason: "doom loop detected: oscillating Read/Grep", mutations: [mutation],
    }), failureClass: "incomplete_work", strategy: "narrow_scope", signal: "Loop detected" },
  ];
  let passed = 0;
  for (const row of cases) {
    const result = diagnoseFailure(row.ep);
    expect(result.failureClass).toBe(row.failureClass);
    expect(result.strategy).toBe(row.strategy);
    if (row.retriable !== undefined) expect(result.retriable).toBe(row.retriable);
    if (row.signal) expect(result.signal).toContain(row.signal);
    passed++;
  }
  expect(cases).toHaveLength(7);
  expect(passed).toBe(7);
  expect(passed / cases.length).toBe(1);
});

test("GEN-041 fresh-context gate: 5/5 = 100%", () => {
  let passed = 0;
  const gate = (l: AgentLessonRecord) => regressionGate({
    lesson: l, holdoutEpisodes: [holdout()], otherEpisodes: [],
  });

  const leakTmp = gate(lesson({ body: "Depend on /tmp/probe.ts." }));
  expect(leakTmp.verdict).toBe("REJECT");
  expect(leakTmp.freshContext.overfitted).toBe(true);
  expect(leakTmp.freshContext.valid).toBe(false);
  passed++;

  const leakWorktree = gate(lesson({
    description: "Use /Users/macmini/.nakata/worktrees/w1/src/a.ts.",
  }));
  expect(leakWorktree.verdict).toBe("REJECT");
  expect(leakWorktree.freshContext.overfitted).toBe(true);
  expect(leakWorktree.freshContext.valid).toBe(false);
  passed++;

  const others = Array.from({ length: 3 }, (_, i) => episode({
    episodeId: "other" + i, outcome: "VERIFIED",
    toolTrace: [{
      sequence: 1, name: "Read", inputHash: "x", resultHash: "y", isError: false, durationMs: 1,
    }],
    checks: [check("passed")],
  }));
  const applicability = freshContextCritic({
    lesson: lesson({ tags: ["tool:read", "check:verify"], verified: false }),
    otherEpisodes: others,
  });
  expect(applicability.overfitted).toBe(false);
  passed++;

  const harmful = lesson({
    recentUses: [true, false, false, false].map((success) => ({
      success, at: "2026-01-01T00:00:00.000Z",
    })),
  });
  const degraded = gate(harmful);
  expect(degraded.verdict).toBe("REJECT");
  expect(degraded.freshContext.reasons).toContain("Lesson rolling success rate degraded");
  passed++;

  const pipeline = runSelfImprovingPipeline({
    episode: episode({ episodeId: "current", outcome: "VERIFIED" }),
    lessons: [harmful, lesson({ name: "healthy-later" })],
    holdoutEpisodes: [holdout()], otherEpisodes: others, home: home(),
  });
  expect(pipeline.regressionGate?.verdict).toBe("REJECT");
  expect(pipeline.regressionGate?.freshContext.reasons).toContain("Lesson rolling success rate degraded");
  passed++;

  expect(passed).toBe(5);
  expect(passed / 5).toBe(1);
});

test("GEN-041 evidence and guidance: 3/3 = 100%", () => {
  let passed = 0;
  const ranked = home();
  seedRules(ranked, [
    { text: "Low evidence", n: 5, hotfixRate: 0.2 },
    { text: "High evidence", n: 30, hotfixRate: 0.8 },
    { text: "Pinned priority", state: "candidate", pinned: true, n: 1, hotfixRate: 0.1 },
  ]);
  expect(darwinRulesForInjection(ranked)).toEqual([
    "Pinned priority", "High evidence", "Low evidence",
  ]);
  passed++;

  const sanitized = home();
  seedRules(sanitized, [
    { text: "Stable first", n: 12, hotfixRate: 0.59 },
    { text: "Stable second", n: 12, hotfixRate: 0.59 },
    { text: "Inspect /tmp/private-probe.ts", n: 1, hotfixRate: 0.1 },
    { text: " stable   FIRST. ", n: 12, hotfixRate: 0.59 },
  ]);
  expect(darwinRulesForInjection(sanitized)).toEqual([
    "Stable first", "Stable second", "Inspect <ephemeral>",
  ]);
  passed++;

  const merged = home();
  const failureDir = join(merged, ".svelka", "failure-memory");
  const appliedDir = join(merged, ".svelka", "meta-improvement");
  mkdirSync(failureDir, { recursive: true });
  mkdirSync(appliedDir, { recursive: true });
  writeFileSync(join(failureDir, "guardrails.json"), JSON.stringify([{
    id: "guardrail", text: "Verify   before claiming completion!", active: true,
    verified: true, evidenceCount: 5, createdAt: "2026-01-01T00:00:00.000Z",
  }]));
  writeFileSync(join(appliedDir, "applied.json"), JSON.stringify([{
    id: "proposal", confidence: 0.9, evidenceEpisodeIds: ["a", "b"],
    createdAt: "2026-01-01T00:00:00.000Z",
    improvement: { content: " verify before CLAIMING completion." },
  }]));
  seedRules(merged, [{ text: "VERIFY before claiming completion." }]);
  const guidance = learnedGuidanceSection(merged);
  const lines = guidance.split("\n").filter((line) =>
    line.startsWith("- ") && /verify\s+before\s+claiming\s+completion/i.test(line));
  expect(lines).toEqual(["- Verify   before claiming completion!"]);
  passed++;

  expect(passed).toBe(3);
  expect(passed / 3).toBe(1);
});