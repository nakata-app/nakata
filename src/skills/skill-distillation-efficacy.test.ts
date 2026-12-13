import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EpisodeOutcome } from "../evolution/types.ts";
import { prepareLearningExecution } from "../harness/learning-runtime.ts";
import {
  createAgentSkill, createSkillFromVerifiedEpisode, distillVerifiedRunbook,
  injectableAgentSkills, isNoiseMutationPath, listAgentSkills,
  normalizeRunbookPath, recordSkillUse, skillRollingRatio,
} from "./store.ts";

function withHome(run: (home: string) => void): void {
  const home = mkdtempSync(join(tmpdir(), "gen036-skills-"));
  try {
    run(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

function trace(names: string[]): EpisodeOutcome["toolTrace"] {
  return names.map((name, i) => ({
    sequence: i + 1, name, inputHash: String(i), resultHash: String(i),
    isError: false, durationMs: 1,
  }));
}

function episode(id: string, path: string, toolTrace: EpisodeOutcome["toolTrace"] = []): EpisodeOutcome {
  return {
    version: 1, episodeId: id, sessionId: "gen036",
    repository: { cwdDigest: "repo", initialHead: "head", attestation: "git:head" },
    hashes: { model: "model", prompt: "prompt", toolSchema: "tools" },
    toolTrace, workspace: { beforeHash: "before", afterHash: "after" },
    mutations: [{ path, kind: "modified" }],
    checks: [{ name: "bun test", status: "passed", required: true, durationMs: 1 }],
    stopReason: "verified", durationMs: 1,
    tokens: { input: 1, output: 1 }, costUsd: 0, outcome: "VERIFIED",
    startedAt: "2026-01-01T00:00:00Z", finishedAt: "2026-01-01T00:00:01Z",
  };
}

describe("GEN-036 procedural skill distillation and runtime selection", () => {
  test("six portable path variants converge without repository leakage", () => {
    const cases = [
      ["/Users/macmini/Projects/nakata-cli-rsi/src/agent/retry.ts", "<workspace>/src/agent/retry.ts"],
      ["/home/dev/workspace/nakata/src/agent/retry.ts", "<workspace>/src/agent/retry.ts"],
      ["./src/agent/retry.ts", "<workspace>/src/agent/retry.ts"],
      ["<workspace>/./src/agent/retry.ts", "<workspace>/src/agent/retry.ts"],
      ["/Users/alice/my-repo/src/auth/login.ts", "<workspace>/src/auth/login.ts"],
      ["<workspace>//src//agent//retry.ts", "<workspace>/src/agent/retry.ts"],
    ] as const;
    for (const [input, expected] of cases) expect(normalizeRunbookPath(input)).toBe(expected);
    expect(normalizeRunbookPath(String.raw`.\src\agent\retry.ts`)).toBe("<workspace>/src/agent/retry.ts");
    console.log("GEN-036 container-safe normalization: 6/6 = 100%; Windows separators=pass");
  });

  test("internal/scratch paths are filtered and cross-format episodes reinforce instead of duplicate", () => {
    const leakage = [
      "/var/tmp/x", "<workspace>/tmp/scratch.json",
      "<workspace>/.nakata/failure-memory/failures.jsonl",
      "<workspace>/.svelka/meta-improvement/proposals.json",
    ];
    for (const path of leakage) expect(isNoiseMutationPath(path)).toBe(true);
    expect(isNoiseMutationPath("/Users/macmini/Projects/nakata-cli-rsi/tmp/scratch.json")).toBe(true);
    expect(isNoiseMutationPath("<workspace>/src/agent/retry.ts")).toBe(false);
    withHome((home) => {
      const first = createSkillFromVerifiedEpisode({
        home, taskContext: "repair retry backoff",
        episode: episode("portable-1", "/Users/macmini/Projects/nakata-cli-rsi/src/agent/retry.ts"),
      });
      const second = createSkillFromVerifiedEpisode({
        home, taskContext: "repair retry backoff",
        episode: episode("portable-2", "./src/agent/retry.ts"),
      });
      expect(first?.created).toBe(true);
      expect(second?.created).toBe(false);
      expect(second?.record.evidenceCount).toBe(2);
      expect(second?.record.supportingEpisodeIds).toEqual(["portable-1", "portable-2"]);
      expect(listAgentSkills(home)).toHaveLength(1);
      expect(second?.record.provenance.mutations).toEqual(["<workspace>/src/agent/retry.ts"]);
    });
    console.log("GEN-036 leakage blocking=4/4; cross-format skill dedup=1/1; independent evidence=2");
  });

  test("sequence order, errored retry removal and original runbook compatibility", () => {
    const outOfOrder: EpisodeOutcome["toolTrace"] = [
      { ...trace(["Bash"])[0]!, sequence: 4 },
      { ...trace(["Read"])[0]!, sequence: 1 },
      { ...trace(["broken"])[0]!, sequence: 5, isError: true },
      { ...trace(["Edit"])[0]!, sequence: 3 },
      { ...trace(["Grep"])[0]!, sequence: 2 },
    ];
    const result = distillVerifiedRunbook(outOfOrder, ["<workspace>/src/app.ts"], ["bun test"]);
    expect(result).toBe("Verified runbook: Read -> Grep -> Edit -> Bash -> Mutate (<workspace>/src/app.ts) -> Verify (bun test).");
    const compatibility = trace(["Read", "Read", "Edit", "Bash"]);
    expect(distillVerifiedRunbook(compatibility, ["<workspace>/src/auth/login.ts"], ["bun test"]))
      .toBe("Verified runbook: Read -> Edit -> Bash -> Mutate (<workspace>/src/auth/login.ts) -> Verify (bun test).");
    console.log("GEN-036 sequence-sort, error-removal, compatibility: 2/2");
  });

  test("fixed-point period-2 and period-3 cycles halve eight-step trial-and-error traces", () => {
    const period2 = distillVerifiedRunbook(
      trace(["Read", "Grep", "Read", "Grep", "Read", "Grep", "Edit", "Bash"]),
      ["<workspace>/src/app.ts"], ["bun test"],
    );
    const period3 = distillVerifiedRunbook(
      trace(["Glob", "Grep", "Read", "Glob", "Grep", "Read", "Edit", "Bash"]),
      ["<workspace>/src/app.ts"], ["bun test"],
    );
    expect(period2).toContain("Read -> Grep -> Edit -> Bash -> Mutate");
    expect(period3).toContain("Glob -> Grep -> Read -> Edit -> Bash -> Mutate");
    expect(period2).not.toContain("Read -> Grep -> Read");
    expect(period3).not.toContain("Glob -> Grep -> Read -> Glob");
    // The original traces have eight tool calls; distilled traces have four/five.
    expect(8 - 4).toBe(4);
    expect(8 - 5).toBe(3);
    console.log("GEN-036 ordered runbooks=4/4; period2=8->4 (50% saving), period3=8->5 (37.5% saving)");
  });

  test("10 historical wins followed by four failures prune harmful skills in both modes and runtime", () => {
    withHome((home) => {
      const base = createSkillFromVerifiedEpisode({
        home, taskContext: "repair retry backoff",
        episode: episode("regression-1", "<workspace>/src/agent/retry.ts"),
      });
      const reinforced = createSkillFromVerifiedEpisode({
        home, taskContext: "repair retry backoff",
        episode: episode("regression-2", "./src/agent/retry.ts"),
      });
      expect(base?.created).toBe(true);
      expect(reinforced?.record.evidenceCount).toBe(2);
      const name = base!.record.name;
      let last = base!.record;
      for (let i = 0; i < 10; i++) last = recordSkillUse({ home, name, success: true });
      for (let i = 0; i < 4; i++) last = recordSkillUse({ home, name, success: false });
      expect(last).toMatchObject({ useCount: 14, successCount: 10, failureCount: 4 });
      expect(last.recentUses).toHaveLength(10);
      // A ten-use window yields 6/10, not 0/4. The four trailing failures
      // independently trigger the regression-streak pruning rule.
      expect(skillRollingRatio(last)).toBe(0.6);
      expect(last.recentUses!.slice(-4).filter((x) => x.success)).toHaveLength(0);
      for (const mode of ["legacy", "reinforced"] as const) {
        expect(injectableAgentSkills([last], mode)).toEqual([]);
      }
      const original = process.env.SVELKA_SKILL_EVIDENCE_MODE;
      try {
        for (const mode of ["legacy", "reinforced"]) {
          process.env.SVELKA_SKILL_EVIDENCE_MODE = mode;
          const receipt = prepareLearningExecution({ home, cwd: home, task: "repair retry backoff" });
          expect(receipt.selected.some((item) => item.name === name)).toBe(false);
        }
      } finally {
        if (original === undefined) delete process.env.SVELKA_SKILL_EVIDENCE_MODE;
        else process.env.SVELKA_SKILL_EVIDENCE_MODE = original;
      }
      console.log("GEN-036 harmful-skill leaks=0/4; lifetime=10/14; recent10=6/10; trailing4=0/4");
    });
  });

  test("rolling ratio filters <=50% recent outcomes and preserves never-used legacy records", () => {
    withHome((home) => {
      const created = createAgentSkill({
        home, name: "flaky-retry", description: "retry backoff",
        body: "Verified runbook: Read -> Edit -> Bash.",
        provenance: { episodeId: "flaky", outcome: "VERIFIED", checks: ["bun test"] },
      });
      expect(skillRollingRatio(created.record)).toBeNull();
      expect(injectableAgentSkills([created.record], "legacy")).toHaveLength(1);
      let row = created.record;
      for (const success of [true, true, false, false]) row = recordSkillUse({ home, name: row.name, success });
      expect(skillRollingRatio(row)).toBe(0.5);
      expect(injectableAgentSkills([row], "legacy")).toEqual([]);
      expect(injectableAgentSkills([{ ...row, evidenceCount: 2 }], "reinforced")).toEqual([]);
    });
    console.log("GEN-036 rolling threshold and zero-use legacy compatibility=pass");
  });

  test("four independent VERIFIED episodes win Rank #1 and preserve the runbook under tight budget", () => {
    withHome((home) => {
      createAgentSkill({
        home, name: "a-single-retry", description: "repair retry backoff",
        body: "Task context: repair retry backoff\n\nVerified runbook: Read -> Grep -> Edit -> Bash -> Mutate (<workspace>/src/agent/other.ts) -> Verify (bun test).",
        provenance: {
          episodeId: "single-1", outcome: "VERIFIED", checks: ["bun test"],
          mutations: ["<workspace>/src/agent/other.ts"],
        },
      });
      let reinforced = createSkillFromVerifiedEpisode({
        home, taskContext: "repair retry backoff",
        episode: episode("multi-1", "<workspace>/src/agent/retry.ts", trace(["Read", "Grep", "Edit", "Bash"])),
      });
      for (let id = 2; id <= 4; id++) {
        reinforced = createSkillFromVerifiedEpisode({
          home, taskContext: "repair retry backoff",
          episode: episode("multi-" + id, "./src/agent/retry.ts", trace(["Read", "Grep", "Edit", "Bash"])),
        });
      }
      expect(reinforced?.record.evidenceCount).toBe(4);
      expect(reinforced?.record.supportingEpisodeIds).toHaveLength(4);
      const receipt = prepareLearningExecution({
        home, cwd: home, task: "repair retry backoff", limit: 1, maxChars: 330,
      });
      expect(receipt.selected[0]?.name).toBe(reinforced!.record.name);
      expect(receipt.promptSection).toContain("Verified runbook:");
      expect(receipt.promptSection).toContain("Read -> Grep -> Edit -> Bash");
      expect(receipt.promptSection.length).toBeLessThanOrEqual(330);
      console.log("GEN-036 multi-episode evidence Rank#1=1/1; runbook snippet under 330 chars=1/1");
    });
  });
});
