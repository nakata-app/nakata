import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EpisodeOutcome } from "../evolution/types.ts";
import {
  acceptedImprovementsForInjection,
  analyzePatterns,
  generateProposals,
  recordEpisode,
  type ImprovementProposal,
} from "./meta-improvement.ts";
import {
  activeGuardrailRecordsForInjection,
  classifyFailureType,
  generateGuardrails,
  recordFailure,
  type Guardrail,
  type FailureRecord,
} from "./failure-memory.ts";

const homes: string[] = [];
function home(): string {
  const dir = mkdtempSync(join(tmpdir(), "nakata-gen035-"));
  homes.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function episode(id: string, overrides: Partial<EpisodeOutcome> = {}): EpisodeOutcome {
  return {
    version: 1,
    episodeId: id,
    sessionId: "gen035",
    repository: { cwdDigest: "repo", initialHead: "head", attestation: "git:head" },
    hashes: { model: "model", prompt: "prompt", toolSchema: "tools" },
    toolTrace: [],
    workspace: { beforeHash: "before", afterHash: "after" },
    mutations: [],
    checks: [],
    stopReason: "failure",
    durationMs: 10,
    tokens: { input: 500, output: 500 },
    costUsd: 0,
    outcome: "FAILED",
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:01.000Z",
    ...overrides,
  } as EpisodeOutcome;
}

const mutation = [{ path: "src/a.ts" }] as EpisodeOutcome["mutations"];
const failedCheck = [{ name: "unit", status: "failed" as const, required: true, durationMs: 1 }];
const failedBash = [{
  sequence: 1, name: "Bash", inputHash: "in", resultHash: "out",
  isError: true, durationMs: 1,
}];

function proposals(homeDir: string): ImprovementProposal[] {
  return JSON.parse(readFileSync(
    join(homeDir, ".svelka", "meta-improvement", "proposals.json"), "utf8",
  )) as ImprovementProposal[];
}

test("GEN-035: 5/5 three-episode patterns become proposals; open evidence is strengthened", () => {
  let detected = 0;

  // 3 x 1,000 and 3 x 20,000 tokens: arithmetic mean 10,500, old threshold 31,500.
  const tokenHome = home();
  for (let i = 0; i < 6; i++) {
    recordEpisode(episode("token-" + i, {
      outcome: "VERIFIED",
      tokens: i < 3 ? { input: 500, output: 500 } : { input: 10_000, output: 10_000 },
    }), tokenHome);
  }
  const tokenPattern = analyzePatterns(tokenHome).find((p) => p.key === "prompt:token-spike");
  expect(tokenPattern?.episodeIds).toEqual(["token-3", "token-4", "token-5"]);
  expect(tokenPattern?.confidence).toBeGreaterThanOrEqual(0.6);
  expect(tokenPattern?.evidence[0]).toContain("1000");
  const tokenProposal = generateProposals(tokenHome)
    .find((p) => p.patternKey === "prompt:token-spike");
  expect(tokenProposal?.evidenceEpisodeIds).toHaveLength(3);
  detected++;

  const scenarios = [
    {
      key: "tool_selection:tool-failures:Bash",
      overrides: { mutations: mutation, toolTrace: failedBash },
    },
    {
      key: "error_handling:check-failures:unit",
      overrides: { mutations: mutation, checks: failedCheck },
    },
    {
      key: "workflow:no-mutations",
      overrides: { stopReason: "incomplete task" },
    },
    {
      key: "error_handling:provider-rate-limit",
      overrides: { mutations: mutation, stopReason: "503 Model şu anda dolu" },
    },
  ] as const;

  let toolHome = "";
  for (const scenario of scenarios) {
    const dir = home();
    if (scenario.key.startsWith("tool_selection")) toolHome = dir;
    for (let i = 0; i < 3; i++) {
      recordEpisode(episode(scenario.key + "-ep-" + i, scenario.overrides), dir);
    }
    const pattern = analyzePatterns(dir).find((p) => p.key === scenario.key);
    expect(pattern?.episodeIds).toHaveLength(3);
    expect(pattern?.confidence).toBeGreaterThanOrEqual(0.6);
    const generated = generateProposals(dir);
    expect(generated.some((p) => p.patternKey === scenario.key)).toBe(true);
    detected++;
  }
  expect(detected).toBe(5);
  console.log("GEN-035 pattern proposal recall: 5/5 = 100%; token-spike: 3/3 captured");

  // The same open proposal grows evidence in-place; no second creation.
  const original = proposals(toolHome)
    .find((p) => p.patternKey === "tool_selection:tool-failures:Bash")!;
  for (let i = 3; i < 5; i++) {
    recordEpisode(episode("tool_selection:tool-failures:Bash-ep-" + i, {
      mutations: mutation, toolTrace: failedBash,
    }), toolHome);
  }
  expect(generateProposals(toolHome)).toEqual([]);
  const strengthened = proposals(toolHome).find((p) => p.id === original.id)!;
  expect(new Set(strengthened.evidenceEpisodeIds).size).toBe(5);
  expect(strengthened.confidence).toBeGreaterThan(original.confidence);
  expect(proposals(toolHome).filter((p) => p.id === original.id)).toHaveLength(1);

  // Validated-but-not-yet-accepted proposals remain strengthen-able too.
  const metaFile = join(toolHome, ".svelka", "meta-improvement", "proposals.json");
  const validated = proposals(toolHome);
  validated.find((p) => p.id === original.id)!.status = "validated";
  writeFileSync(metaFile, JSON.stringify(validated) + "\n");
  recordEpisode(episode("tool_selection:tool-failures:Bash-ep-5", {
    mutations: mutation, toolTrace: failedBash,
  }), toolHome);
  expect(generateProposals(toolHome)).toEqual([]);
  const reinforced = proposals(toolHome).find((p) => p.id === original.id)!;
  expect(reinforced.status).toBe("validated");
  expect(reinforced.evidenceEpisodeIds).toHaveLength(6);
  expect(reinforced.confidence).toBeGreaterThan(strengthened.confidence);
  console.log("GEN-035 open proposal evidence: 3 -> 5 -> 6, duplicate proposals: 0");
});

test("GEN-035: 5/5 failure classifications and critical regression guardrail", () => {
  const regression = episode("regression-0", { mutations: mutation, checks: failedCheck });
  expect(classifyFailureType(regression)).toBe("regression");
  const dir = home();
  const result = recordFailure({ home: dir, episode: regression });
  expect(result).toMatchObject({
    failureType: "regression",
    severity: "critical",
    rootCause: "Verification check failed after mutation: unit",
  });
  for (let i = 1; i < 3; i++) {
    const next = recordFailure({
      home: dir,
      episode: episode("regression-" + i, { mutations: mutation, checks: failedCheck }),
    });
    expect(next?.failureType).toBe("regression");
  }
  const [guardrail] = generateGuardrails(dir);
  expect(guardrail?.category).toBe("error_handling");
  expect(guardrail?.text).toContain("## Guardrail: Regression Pattern");

  const cases: Array<[string, Partial<EpisodeOutcome>, FailureRecord["failureType"]]> = [
    ["429", { stopReason: "429 rate limit" }, "provider_error"],
    ["503", { stopReason: "503 Model şu anda dolu" }, "provider_error"],
    ["permission", { stopReason: "permission denied" }, "permission"],
    ["legacy-bash", { toolTrace: failedBash, checks: failedCheck }, "incomplete"],
  ];
  for (const [id, overrides, expected] of cases) {
    const ep = episode(id, overrides);
    expect(classifyFailureType(ep)).toBe(expected);
    expect(recordFailure({ home: dir, episode: ep })?.failureType).toBe(expected);
  }
  // Unavailable provider families and explicit authorization errors.
  for (const reason of ["529 overloaded", "stream stalled", "hung connection", "quota exceeded"]) {
    expect(classifyFailureType(episode("extra-" + reason, { stopReason: reason })))
      .toBe("provider_error");
  }
  expect(classifyFailureType(episode("forbidden", { stopReason: "unauthorized / forbidden" })))
    .toBe("permission");
  console.log("GEN-035 classification recall: 5/5 = 100%; critical regression guardrail: generated");
});

test("GEN-035: 2/2 injection rankings respect confidence and evidence", () => {
  const dir = home();
  const metaRoot = join(dir, ".svelka", "meta-improvement");
  mkdirSync(metaRoot, { recursive: true });
  function applied(id: string, confidence: number, evidenceCount: number): ImprovementProposal {
    return {
      id, createdAt: "2026-01-01T00:00:00.000Z",
      appliedAt: "2026-01-02T00:00:00.000Z",
      domain: "prompt", status: "accepted", description: id,
      triggerPattern: id, evidenceEpisodeIds: Array.from(
        { length: evidenceCount }, (_, i) => id + "-ep-" + i,
      ),
      confidence, validated: true,
      improvement: { type: "add_to_prompt", target: "system prompt", content: id + " rule" },
    };
  }
  writeFileSync(join(metaRoot, "applied.json"), JSON.stringify([
    applied("low", 0.6, 3),
    applied("high-less-evidence", 0.95, 4),
    applied("high-more-evidence", 0.95, 6),
  ]));
  expect(acceptedImprovementsForInjection(dir, 2)).toEqual([
    "high-more-evidence rule", "high-less-evidence rule",
  ]);

  const failureRoot = join(dir, ".svelka", "failure-memory");
  mkdirSync(failureRoot, { recursive: true });
  function guardrail(id: string, count: number): Guardrail {
    return {
      id, createdAt: "2026-01-01T00:00:00.000Z", patternId: id,
      text: id + " guardrail", category: "error_handling",
      active: true, evidenceCount: count, lastTriggeredAt: null, verified: true,
    };
  }
  writeFileSync(join(failureRoot, "guardrails.json"), JSON.stringify([
    guardrail("low", 3), guardrail("high", 6),
  ]));
  expect(activeGuardrailRecordsForInjection(dir).map((g) => g.id))
    .toEqual(["high", "low"]);
  console.log("GEN-035 injection ranking: 2/2 = 100%; 6-evidence guardrail: Rank #1");
});
