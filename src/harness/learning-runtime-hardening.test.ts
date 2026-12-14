import { describe, expect, test } from "bun:test";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EpisodeOutcome } from "../evolution/types.ts";
import { createAgentSkill } from "../skills/store.ts";
import { createAgentLesson } from "./auto-lesson.ts";
import {
  activeGuardrailRecordsForInjection, activeGuardrailsForInjection, generateGuardrails,
  recordFailure, recordGuardrailEvidence,
} from "./failure-memory.ts";
import {
  applyLearningOutcome, prepareLearningExecution, recordLearningExposure,
} from "./learning-runtime.ts";

function episode(id: string, outcome: EpisodeOutcome["outcome"]): EpisodeOutcome {
  return {
    version: 1, episodeId: id, sessionId: "gen017",
    repository: { cwdDigest: "repo", initialHead: "head", attestation: "git:head" },
    hashes: { model: "m", prompt: "p", toolSchema: "t" },
    toolTrace: [], workspace: { beforeHash: "a", afterHash: "b" },
    mutations: [{ path: "src/gateway-regression.ts", kind: "modified" }],
    checks: [{ name: "gateway regression verification", status: outcome === "VERIFIED" ? "passed" : "failed", required: true, durationMs: 1 }],
    stopReason: "gateway regression validation", durationMs: 1,
    tokens: { input: 1, output: 1 }, costUsd: 0, outcome,
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:01.000Z",
  };
}

function addSkill(home: string, name = "gateway-regression-skill"): string {
  return createAgentSkill({
    home, name, description: "Gateway regression verification",
    body: "Gateway regression verification requires inspecting checks.",
    provenance: { episodeId: "skill-proof", outcome: "VERIFIED", checks: ["gateway regression"], mutations: ["src/gateway-regression.ts"] },
  }).path;
}

function verifiedGuardrail(home: string) {
  for (const id of ["failure-1", "failure-2", "failure-3"]) {
    expect(recordFailure({ home, episode: episode(id, "FAILED") })).not.toBeNull();
  }
  const [guardrail] = generateGuardrails(home);
  expect(guardrail).toBeDefined();
  for (const id of ["proof-1", "proof-2", "proof-3"]) {
    recordGuardrailEvidence({ home, guardrailId: guardrail!.id, episodeId: id });
  }
  return guardrail!;
}

describe("GEN-017 learning runtime hardening", () => {
  test("a selected guardrail never creates skill injection, and its real ID earns audited outcome evidence", () => {
    const home = mkdtempSync(join(tmpdir(), "gen017-loop-"));
    try {
      const guardrail = verifiedGuardrail(home);
      const records = activeGuardrailRecordsForInjection(home);
      expect(records).toEqual([{ id: guardrail.id, text: guardrail.text, category: guardrail.category }]);
      expect(activeGuardrailsForInjection(home)).toEqual([guardrail.text]);
      const receipt = prepareLearningExecution({
        home, cwd: home, task: "gateway regression validation", executionId: "gen017-exposure",
      });
      expect(receipt.selected.some((item) => item.name === guardrail.id && item.source === "guardrail")).toBe(true);
      expect(receipt.selected.some((item) => item.name.startsWith("anti-pattern-"))).toBe(false);
      expect(() => recordLearningExposure({ home, receipt })).not.toThrow();
      expect(existsSync(join(home, ".svelka", "skills"))).toBe(false);
      const scored = applyLearningOutcome({ home, receipt, episode: episode("proof-4", "VERIFIED") });
      expect(scored.scored).toContain(guardrail.id);
      const root = join(home, ".svelka", "failure-memory");
      const stored = JSON.parse(readFileSync(join(root, "guardrails.json"), "utf8")) as Array<{
        id: string; evidenceCount: number; evidenceEpisodeIds: string[];
      }>;
      expect(stored.find((g) => g.id === guardrail.id)).toMatchObject({
        evidenceCount: 4, evidenceEpisodeIds: ["proof-1", "proof-2", "proof-3", "proof-4"],
      });
      const log = readFileSync(join(root, "guardrail-log.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
      expect(log.some((item) => item.action === "evidence" && item.guardrailId === guardrail.id && item.episodeId === "proof-4")).toBe(true);
      applyLearningOutcome({ home, receipt, episode: episode("proof-4", "VERIFIED") });
      const twice = JSON.parse(readFileSync(join(root, "guardrails.json"), "utf8"));
      expect(twice[0].evidenceCount).toBe(4);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("the legitimate .svelka -> .nakata sibling alias supports memory, skills, and project lessons", () => {
    const home = mkdtempSync(join(tmpdir(), "gen017-alias-"));
    try {
      mkdirSync(join(home, ".nakata"));
      symlinkSync(".nakata", join(home, ".svelka"), "dir");
      addSkill(home);
      recordFailure({ home, episode: episode("alias-failure", "FAILED") });
      expect(existsSync(join(home, ".nakata", "failure-memory", "failures.jsonl"))).toBe(true);
      const dev = join(home, ".nakata", "learning", "development-lessons.md");
      writeFileSync(dev, "## Gateway regression verification\n- Lesson: Gateway regression validation requires a fresh project check.\n");
      const receipt = prepareLearningExecution({
        home, cwd: home, task: "gateway regression validation", limit: 6, maxChars: 2000,
      });
      expect(receipt.selected.some((item) => item.source === "skill")).toBe(true);
      expect(receipt.selected.some((item) => item.source === "development")).toBe(true);
      expect(receipt.promptSection).toContain("fresh project check");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("foreign, dangling, and failure-memory symlinks fail closed", () => {
    const safeHome = mkdtempSync(join(tmpdir(), "gen017-safe-"));
    const outside = mkdtempSync(join(tmpdir(), "gen017-out-"));
    try {
      mkdirSync(join(outside, "learning"));
      writeFileSync(join(outside, "learning", "development-lessons.md"), "## Gateway regression\n- Lesson: OUTSIDE_PRIVATE_TEXT\n");
      for (const target of [outside, join(outside, "missing")]) {
        const home = mkdtempSync(join(tmpdir(), "gen017-foreign-"));
        try {
          mkdirSync(join(home, ".nakata"));
          symlinkSync(target, join(home, ".svelka"), "dir");
          expect(() => recordFailure({ home, episode: episode("bad-alias", "FAILED") })).toThrow("refuses symlink");
          let section = "";
          try {
            section = prepareLearningExecution({ home: safeHome, cwd: home, task: "gateway regression" }).promptSection;
          } catch (error) {
            expect(String(error)).toContain("symlink");
          }
          expect(section).not.toContain("OUTSIDE_PRIVATE_TEXT");
        } finally {
          rmSync(home, { recursive: true, force: true });
        }
      }
      const home = mkdtempSync(join(tmpdir(), "gen017-root-link-"));
      try {
        mkdirSync(join(home, ".svelka"));
        symlinkSync(outside, join(home, ".svelka", "failure-memory"), "dir");
        expect(() => recordFailure({ home, episode: episode("bad-root", "FAILED") })).toThrow("refuses symlink");
        expect(existsSync(join(outside, "failures.jsonl"))).toBe(false);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    } finally {
      rmSync(safeHome, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("symlinked SKILL.md, skill directory, and project evidence never enter a prompt", () => {
    const outside = mkdtempSync(join(tmpdir(), "gen017-secret-outside-"));
    try {
      const foreign = join(outside, "private.txt");
      writeFileSync(foreign, "Gateway regression OUTSIDE_PRIVATE_TEXT");
      for (const entry of ["file", "directory"]) {
        const home = mkdtempSync(join(tmpdir(), "gen017-linked-skill-"));
        try {
          const path = addSkill(home);
          if (entry === "file") {
            rmSync(path);
            symlinkSync(foreign, path);
          } else {
            rmSync(join(home, ".svelka", "skills", "gateway-regression-skill"), { recursive: true });
            const replacement = join(outside, "gateway-regression-skill");
            mkdirSync(replacement, { recursive: true });
            writeFileSync(join(replacement, "SKILL.md"), "Gateway regression OUTSIDE_PRIVATE_TEXT");
            symlinkSync(replacement, join(home, ".svelka", "skills", "gateway-regression-skill"), "dir");
          }
          let section = "";
          try {
            section = prepareLearningExecution({ home, cwd: home, task: "gateway regression" }).promptSection;
          } catch (error) {
            expect(String(error)).toContain("symlink");
          }
          expect(section).not.toContain("OUTSIDE_PRIVATE_TEXT");
        } finally {
          rmSync(home, { recursive: true, force: true });
        }
      }
      for (const entry of ["file", "directory"]) {
        const cwd = mkdtempSync(join(tmpdir(), "gen017-linked-project-"));
        const safeHome = mkdtempSync(join(tmpdir(), "gen017-project-home-"));
        try {
          const learning = join(cwd, ".svelka", "learning");
          mkdirSync(learning, { recursive: true });
          if (entry === "file") {
            symlinkSync(foreign, join(learning, "development-lessons.md"));
          } else {
            rmSync(learning, { recursive: true });
            symlinkSync(outside, learning, "dir");
          }
          const receipt = prepareLearningExecution({ home: safeHome, cwd, task: "gateway regression" });
          expect(receipt.promptSection).not.toContain("OUTSIDE_PRIVATE_TEXT");
          expect(receipt.selected.filter((item) => item.source === "development")).toEqual([]);
        } finally {
          rmSync(cwd, { recursive: true, force: true });
          rmSync(safeHome, { recursive: true, force: true });
        }
      }
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("legacy skill, lesson, guardrail and project evidence redact credential shapes before truncation", () => {
    const home = mkdtempSync(join(tmpdir(), "gen017-redact-"));
    const sk = "sk-" + "A".repeat(28);
    const bearer = "Bearer " + "B".repeat(30);
    const aws = "AKIA" + "C".repeat(16);
    const gh = "ghp_" + "D".repeat(36);
    try {
      const path = addSkill(home);
      writeFileSync(path, "---\nname: gateway-regression-skill\n---\nGateway regression authorization " + sk + " " + gh + "\n");
      const lesson = createAgentLesson({
        home, name: "gateway-legacy-lesson", kind: "do",
        description: "Gateway regression verification",
        body: "Gateway regression initial lesson",
        provenance: { episodeId: "legacy", outcome: "VERIFIED", checks: ["gateway regression"], failedTools: [] },
      }).record;
      lesson.verified = true;
      lesson.body = "Gateway regression authorization " + bearer;
      writeFileSync(join(home, ".svelka", "learning", "lessons", "records", "gateway-legacy-lesson.json"), JSON.stringify(lesson));
      const guardrail = verifiedGuardrail(home);
      const grPath = join(home, ".svelka", "failure-memory", "guardrails.json");
      const guards = JSON.parse(readFileSync(grPath, "utf8"));
      guards[0].text = guards[0].text + "\nGateway regression credential " + aws;
      writeFileSync(grPath, JSON.stringify(guards));
      writeFileSync(join(home, ".svelka", "learning", "development-lessons.md"),
        "## Gateway regression\n- Lesson: Gateway regression authorization " + gh + "\n");
      const receipt = prepareLearningExecution({
        home, cwd: home, task: "gateway regression verification", maxChars: 4000, limit: 8,
      });
      expect(receipt.selected.map((item) => item.source).sort()).toEqual(["development", "guardrail", "lesson", "skill"]);
      expect(receipt.selected.some((item) => item.name === guardrail.id)).toBe(true);
      expect(receipt.promptSection).toContain("[redacted: secret]");
      for (const secret of [sk, bearer, aws, gh]) {
        expect(receipt.promptSection).not.toContain(secret);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("invalid, non-finite, and tiny prompt budgets return consistent selections", () => {
    const home = mkdtempSync(join(tmpdir(), "gen017-budget-"));
    try {
      addSkill(home);
      for (const maxChars of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, 10, 50, 160, 300, 400]) {
        const receipt = prepareLearningExecution({
          home, cwd: home, task: "gateway regression verification", maxChars,
        });
        if (!Number.isFinite(maxChars) || maxChars <= 0 || maxChars <= 50) {
          expect(receipt.promptSection).toBe("");
          expect(receipt.selected).toEqual([]);
        } else {
          expect(receipt.promptSection.length).toBeLessThanOrEqual(maxChars);
          if (!receipt.promptSection) expect(receipt.selected).toEqual([]);
        }
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
