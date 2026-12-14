import { afterEach, expect, test } from "bun:test";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync,
  symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EpisodeOutcome } from "../evolution/types.ts";
import {
  PROPOSAL_LOG_WINDOW, acceptProposal, acceptedImprovementsForInjection,
  analyzePatterns, generateProposals, recordEpisode, rejectProposal,
  reviewProposals, summarizeEpisode, type ImprovementProposal,
} from "./meta-improvement.ts";

const homes: string[] = [];
afterEach(() => {
  for (const path of homes.splice(0)) rmSync(path, { recursive: true, force: true });
});
function home(): string {
  const path = mkdtempSync(join(tmpdir(), "nakata-meta-state-"));
  homes.push(path);
  return path;
}
function root(path: string): string {
  return join(path, ".svelka", "meta-improvement");
}
function file(path: string, name: string): string {
  return join(root(path), name);
}
function readProposals(path: string): ImprovementProposal[] {
  return JSON.parse(readFileSync(file(path, "proposals.json"), "utf8")) as ImprovementProposal[];
}
function writeProposals(path: string, proposals: ImprovementProposal[]): void {
  mkdirSync(root(path), { recursive: true, mode: 0o700 });
  writeFileSync(file(path, "proposals.json"), JSON.stringify(proposals, null, 2) + "\n");
}
function proposal(id: string, status: ImprovementProposal["status"] = "proposed",
  content = "Fix the same rule", createdAt = "2026-01-01T00:00:00.000Z"): ImprovementProposal {
  return {
    id, createdAt, domain: "workflow", status,
    description: "test", triggerPattern: "test",
    evidenceEpisodeIds: ["a", "b", "c", "d", "e", "f"],
    confidence: 0.9, validated: status !== "proposed",
    improvement: { type: "modify_workflow", target: "SVELKA.md", content },
  };
}
function episode(id: string): EpisodeOutcome {
  return {
    version: 1, episodeId: id, sessionId: "test",
    repository: { cwdDigest: "r", initialHead: "h", attestation: "git:head" },
    hashes: { model: "m", prompt: "p", toolSchema: "t" },
    toolTrace: [], workspace: { beforeHash: "a", afterHash: "a" },
    mutations: [], checks: [], stopReason: "finished", durationMs: 1,
    tokens: { input: 1, output: 1 }, costUsd: 0, outcome: "VERIFIED",
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:01.000Z",
  };
}
function badTool(name: string, sequence: number): EpisodeOutcome["toolTrace"][number] {
  return { sequence, name, inputHash: "i", resultHash: "r", isError: true, durationMs: 1 };
}
function badCheck(name: string): EpisodeOutcome["checks"][number] {
  return { name, status: "failed", required: true, durationMs: 1 };
}

test("real sibling .svelka -> .nakata resolves to canonical state directory", () => {
  const h = home();
  mkdirSync(join(h, ".nakata"), { mode: 0o700 });
  symlinkSync(".nakata", join(h, ".svelka"), "dir");
  recordEpisode(episode("alias"), h);
  expect(existsSync(join(h, ".nakata", "meta-improvement", "episodes.jsonl"))).toBe(true);
  expect(analyzePatterns(h)).toEqual([]);
});
test("non-sibling and dangling aliases fail closed, as do meta-root symlinks", () => {
  const external = home();
  const h = home();
  symlinkSync(external, join(h, ".svelka"), "dir");
  expect(() => recordEpisode(episode("foreign"), h)).toThrow("refuses symlink");

  const dangling = home();
  symlinkSync(".missing", join(dangling, ".svelka"), "dir");
  expect(() => recordEpisode(episode("dangling"), dangling)).toThrow("refuses symlink");

  const linkedRoot = home();
  mkdirSync(join(linkedRoot, ".nakata"));
  symlinkSync(".nakata", join(linkedRoot, ".svelka"), "dir");
  symlinkSync(external, join(linkedRoot, ".nakata", "meta-improvement"), "dir");
  expect(() => recordEpisode(episode("linked-root"), linkedRoot)).toThrow("refuses symlink");
  expect(existsSync(join(external, "episodes.jsonl"))).toBe(false);
});
test("terminal proposal states cannot be revived or rejected and produce no mutations", () => {
  const h = home();
  const accepted = proposal("accepted", "accepted");
  const expired = proposal("expired", "expired", "other rule");
  const rejected = proposal("rejected", "rejected", "rejected rule");
  const proposed = { ...proposal("proposed", "proposed", "another rule"), validated: true };
  writeProposals(h, [accepted, expired, rejected, proposed]);
  writeFileSync(file(h, "applied.json"), JSON.stringify([accepted]) + "\n");
  const beforeProposals = readFileSync(file(h, "proposals.json"), "utf8");
  const beforeApplied = readFileSync(file(h, "applied.json"), "utf8");

  expect(acceptProposal(rejected.id, h)).toBe(false);
  expect(acceptProposal(expired.id, h)).toBe(false);
  expect(acceptProposal(proposed.id, h)).toBe(false);
  expect(acceptProposal(accepted.id, h)).toBe(true);
  expect(rejectProposal(accepted.id, "bad", h)).toBe(false);
  expect(rejectProposal(expired.id, "bad", h)).toBe(false);
  expect(rejectProposal(rejected.id, "repeat", h)).toBe(true);
  expect(readFileSync(file(h, "proposals.json"), "utf8")).toBe(beforeProposals);
  expect(readFileSync(file(h, "applied.json"), "utf8")).toBe(beforeApplied);
  expect(existsSync(file(h, "proposal-log.jsonl"))).toBe(false);
});
test("accepted rule expires later validated and proposed duplicates", () => {
  const h = home();
  const accepted = proposal("accepted", "accepted");
  const validated = proposal("late-validated", "validated", accepted.improvement.content,
    "2026-01-03T00:00:00.000Z");
  const pending = proposal("late-proposed", "proposed", accepted.improvement.content,
    "2026-01-04T00:00:00.000Z");
  writeProposals(h, [pending, validated, accepted]);
  writeFileSync(file(h, "applied.json"), JSON.stringify([accepted]) + "\n");
  expect(reviewProposals(h)).toEqual({ validated: [], accepted: [], expired: 2 });
  expect(readProposals(h).map((p) => p.status)).toEqual(["expired", "expired", "accepted"]);
  expect(JSON.parse(readFileSync(file(h, "applied.json"), "utf8"))).toHaveLength(1);
});
test("newest open wins; at equal timestamps validated beats proposed and ID breaks ties", () => {
  const h = home();
  const timestamp = "2026-02-01T00:00:00.000Z";
  writeProposals(h, [
    proposal("proposed", "proposed", "unique rule", timestamp),
    proposal("z-validated", "validated", "unique rule", timestamp),
    proposal("a-validated", "validated", "unique rule", timestamp),
  ]);
  expect(reviewProposals(h)).toEqual({ validated: [], accepted: ["a-validated"], expired: 2 });
  expect(readProposals(h).map((p) => p.status)).toEqual(["expired", "expired", "accepted"]);
  const applied = JSON.parse(readFileSync(file(h, "applied.json"), "utf8")) as ImprovementProposal[];
  expect(applied.map((p) => p.id)).toEqual(["a-validated"]);
  expect(reviewProposals(h)).toEqual({ validated: [], accepted: [], expired: 0 });
});
test("standalone validated proposal is accepted even without a proposed transition", () => {
  const h = home();
  writeProposals(h, [proposal("ready", "validated")]);
  expect(reviewProposals(h)).toEqual({ validated: [], accepted: ["ready"], expired: 0 });
  expect(acceptedImprovementsForInjection(h)).toEqual(["Fix the same rule"]);
});
test("same tool/check repeated three times in one episode cannot manufacture evidence", () => {
  const h = home();
  const duplicated = {
    ...episode("first"),
    toolTrace: [badTool("Bash", 1), badTool("Bash", 2), badTool("Bash", 3)],
    checks: [badCheck("unit"), badCheck("unit"), badCheck("unit")],
  };
  const summary = summarizeEpisode(duplicated);
  expect(summary.failedTools).toEqual(["Bash"]);
  expect(summary.failedChecks).toEqual(["unit"]);
  recordEpisode(duplicated, h);
  recordEpisode(episode("second"), h);
  recordEpisode(episode("third"), h);
  expect(analyzePatterns(h).some((p) => p.key.includes("tool-failures") ||
    p.key.includes("check-failures"))).toBe(false);

  // Old persisted episodes predate summarizeEpisode dedup.
  const legacy = { ...summary, failedTools: ["Bash", "Bash", "Bash"],
    failedChecks: ["unit", "unit", "unit"] };
  writeFileSync(file(h, "episodes.jsonl"),
    [legacy, summarizeEpisode(episode("second")), summarizeEpisode(episode("third"))]
      .map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  expect(analyzePatterns(h).some((p) => p.key.includes("tool-failures") ||
    p.key.includes("check-failures"))).toBe(false);
});
test("check and tool proposals name the failing component rather than generic provider advice", () => {
  const h = home();
  for (let i = 0; i < 6; i++) {
    recordEpisode({ ...episode("ep-" + i),
      toolTrace: [badTool("Bash", 1)], checks: [badCheck("bun test:unit")] }, h);
  }
  const results = generateProposals(h);
  const check = results.find((p) => p.patternKey?.startsWith("error_handling:check-failures:"));
  const tool = results.find((p) => p.patternKey?.startsWith("tool_selection:tool-failures:"));
  expect(check?.improvement.content).toContain("bun test:unit");
  expect(check?.improvement.content).not.toContain("429");
  expect(tool?.improvement.content).toContain("Bash");
});
test("secrets in stop reason, tool name and check name never reach persistent episode/proposal files", () => {
  const h = home();
  const key = "sk-proj-" + "Z".repeat(32);
  const bearer = "Bearer " + "B".repeat(30);
  for (let i = 0; i < 6; i++) {
    recordEpisode({ ...episode("secret-" + i),
      toolTrace: [badTool("Bash " + key, 1)],
      checks: [badCheck("verify " + bearer)],
      stopReason: "429 " + key + " " + bearer }, h);
  }
  const created = generateProposals(h);
  expect(created.length).toBeGreaterThan(0);
  for (const p of created) {
    expect(p.triggerPattern).not.toContain(key);
    expect(p.improvement.content).not.toContain(bearer);
  }
  for (const name of ["episodes.jsonl", "proposals.json", "proposal-log.jsonl"]) {
    const contents = readFileSync(file(h, name), "utf8");
    expect(contents).not.toContain(key);
    expect(contents).not.toContain(bearer);
  }
  reviewProposals(h);
  expect(readFileSync(file(h, "applied.json"), "utf8")).not.toContain(key);
  expect(readFileSync(file(h, "applied.json"), "utf8")).not.toContain(bearer);
});
test("proposal log trims atomically to the newest 1000 JSONL entries", () => {
  const h = home();
  expect(PROPOSAL_LOG_WINDOW).toBe(1000);
  writeProposals(h, [proposal("reject-me")]);
  const oldLog = Array.from({ length: PROPOSAL_LOG_WINDOW },
    (_, index) => JSON.stringify({ action: "old", index })).join("\n") + "\n";
  writeFileSync(file(h, "proposal-log.jsonl"), oldLog);
  expect(rejectProposal("reject-me", "obsolete", h)).toBe(true);
  const entries = readFileSync(file(h, "proposal-log.jsonl"), "utf8").trim().split("\n")
    .map((line) => JSON.parse(line) as { action: string; index?: number });
  expect(entries).toHaveLength(PROPOSAL_LOG_WINDOW);
  expect(entries[0]?.index).toBe(1);
  expect(entries.at(-1)?.action).toBe("reject");
  expect(existsSync(file(h, "proposal-log.jsonl"))).toBe(true);
});
test("corrupt JSONL log is preserved and cannot be overwritten", () => {
  const h = home();
  writeProposals(h, [proposal("reject-me")]);
  writeFileSync(file(h, "proposal-log.jsonl"), '{"partial":');
  expect(() => rejectProposal("reject-me", "reason", h)).toThrow("corrupt");
  expect(readFileSync(file(h, "proposal-log.jsonl"), "utf8")).toBe('{"partial":');
});
test("symlinked audit log is rejected before opening or replacing", () => {
  const h = home();
  const outside = home();
  writeProposals(h, [proposal("reject-me")]);
  const externalLog = join(outside, "log.jsonl");
  writeFileSync(externalLog, '{"safe":true}\n');
  symlinkSync(externalLog, file(h, "proposal-log.jsonl"));
  expect(() => rejectProposal("reject-me", "reason", h)).toThrow("refuses symlink");
  expect(readFileSync(externalLog, "utf8")).toBe('{"safe":true}\n');
});
test("nonpositive and nonfinite injection limits return no improvements", () => {
  const h = home();
  writeProposals(h, [proposal("accepted", "accepted")]);
  writeFileSync(file(h, "applied.json"), JSON.stringify([proposal("accepted", "accepted")]));
  for (const limit of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(acceptedImprovementsForInjection(h, limit)).toEqual([]);
  }
  expect(acceptedImprovementsForInjection(h, 1)).toEqual(["Fix the same rule"]);
});
