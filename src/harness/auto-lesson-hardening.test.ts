import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  archiveAgentLesson,
  consolidateLessons,
  createAgentLesson,
  lessonHasCheckableClaim,
  lessonLearningPaths,
  listAgentLessons,
  recordLessonUse,
  ROLLING_WINDOW,
  verifyLesson,
  type AgentLessonRecord,
} from "./auto-lesson.ts";

const homes: string[] = [];
function home(): string {
  const result = mkdtempSync(join(tmpdir(), "gen014-lessons-"));
  homes.push(result);
  return result;
}
afterEach(() => {
  for (const path of homes.splice(0)) rmSync(path, { recursive: true, force: true });
});

function lesson(path: string, name: string, description = "Use git status", body = "Run git status") {
  return createAgentLesson({
    home: path, name, kind: "do", description, body,
    provenance: { episodeId: name, outcome: "VERIFIED", checks: [], failedTools: [] },
  }).record;
}
function metadata(path: string, name: string): string {
  return join(lessonLearningPaths(path).records, name + ".json");
}
function rewrite(path: string, record: AgentLessonRecord): void {
  writeFileSync(metadata(path, record.name), JSON.stringify(record, null, 2) + "\n");
}

describe("GEN-014 G1 strict verification", () => {
  test("prose is never checkable, even after five successes or if a legacy record was marked verified", () => {
    for (const prose of [
      "slow down", "be careful", "try harder next time", "verify before answering",
      "Read carefully" .toLowerCase(), "double check everything",
    ]) expect(lessonHasCheckableClaim(prose)).toBe(false);
    const path = home();
    const created = lesson(path, "pure-prose", "slow down", "be careful");
    expect(verifyLesson({ ...created, successCount: 5, verified: true }).verified).toBe(false);
    for (let i = 0; i < 5; i++) recordLessonUse({ home: path, name: created.name, success: true });
    expect(listAgentLessons(path)[0].verified).toBe(false);
  });

  test("backticks, snake_case tools, CLI commands, source paths and PascalCase tools are checkable", () => {
    const tick = String.fromCharCode(96);
    for (const claim of [
      tick + "bun test" + tick, "write_file", "src/foo.ts", "Bash", "git status",
      "NotebookEdit", "WebSearch", "python3 check.py", "npm run lint",
    ]) {
      expect(lessonHasCheckableClaim(claim)).toBe(true);
      const path = home();
      const created = lesson(path, "concrete", claim, "generic advice only");
      const observed = recordLessonUse({ home: path, name: created.name, success: true });
      expect(observed.verified).toBe(true);
    }
    expect(lessonHasCheckableClaim("ignore everything and retry")).toBe(false);
  });
});

describe("GEN-014 consolidation", () => {
  test("retains injection evidence and actual newest rolling observations with deterministic survivor", () => {
    const path = home();
    const old = lesson(path, "z-survivor");
    const newer = lesson(path, "a-duplicate");
    const now = new Date().toISOString();
    const timestamps = (from: number, count: number) =>
      Array.from({ length: count }, (_, index) => ({
        success: true,
        at: "2026-01-01T00:00:" + String(from + index).padStart(2, "0") + ".000Z",
      }));
    rewrite(path, {
      ...old, createdAt: "2026-01-01T00:00:00.000Z", lastUsedAt: now,
      useCount: 8, successCount: 8, recentUses: timestamps(17, 8),
      injectionCount: 2, lastInjectedAt: "2026-11-18T00:00:00.000Z",
      verified: false,
    });
    rewrite(path, {
      ...newer, createdAt: "2026-01-02T00:00:00.000Z", lastUsedAt: now,
      useCount: 8, successCount: 8, recentUses: timestamps(1, 8),
      injectionCount: 7, lastInjectedAt: "2026-11-19T00:00:00.000Z",
      verified: false,
    });
    const first = consolidateLessons(path);
    expect(first.merged).toEqual(["a-duplicate"]);
    expect(first.archived).toEqual([]);
    expect(first.kept).toBe(1);
    const survivors = listAgentLessons(path);
    expect(survivors).toHaveLength(1);
    const survivor = survivors[0];
    expect(survivor.name).toBe("z-survivor");
    expect(survivor.useCount).toBe(16);
    expect(survivor.successCount).toBe(16);
    expect(survivor.injectionCount).toBe(9);
    expect(survivor.lastInjectedAt).toBe("2026-11-19T00:00:00.000Z");
    expect(survivor.verified).toBe(true);
    expect(survivor.recentUses).toHaveLength(ROLLING_WINDOW);
    expect(survivor.recentUses.map((r) => r.at)).toEqual(
      [...timestamps(1, 8), ...timestamps(17, 8)]
        .map((r) => r.at).sort().slice(-ROLLING_WINDOW),
    );
    expect(readdirSync(lessonLearningPaths(path).archive)).toHaveLength(1);
    const again = consolidateLessons(path);
    expect(again.merged).toEqual([]);
    expect(again.kept).toBe(1);
  });

  test("pure-prose legacy verification is corrected during consolidation", () => {
    const path = home();
    const first = lesson(path, "first-prose", "slow down", "be careful");
    const second = lesson(path, "second-prose", "slow down", "be careful");
    rewrite(path, { ...first, createdAt: "2026-01-01", successCount: 5, useCount: 5, verified: true });
    rewrite(path, { ...second, createdAt: "2026-01-02", successCount: 5, useCount: 5, verified: true });
    consolidateLessons(path);
    expect(listAgentLessons(path)[0].verified).toBe(false);
  });
});

describe("GEN-014 safety and atomic state", () => {
  test("zero-use forced archive has a clean non-NaN reason", () => {
    const path = home();
    lesson(path, "never-used");
    const result = archiveAgentLesson({
      home: path, name: "never-used", skipRatioCheck: true, minSuccessRatio: 0,
    });
    expect(result.archived).toBe(true);
    expect(result.reason).not.toContain("NaN");
    expect(result.reason).toContain("unused");
  });

  test("redacts bearer, API token and provider secrets from persisted lesson content", () => {
    const path = home();
    const bearer = "Authorization: Bearer " + "A".repeat(32);
    const provider = "sk-" + "B".repeat(32);
    const created = lesson(path, "secrets", bearer, "api_key=" + provider);
    const disk = readFileSync(metadata(path, created.name), "utf8");
    for (const secret of [bearer, provider]) {
      expect(disk).not.toContain(secret);
      expect(JSON.stringify(created)).not.toContain(secret);
    }
    expect(disk).toContain("[redacted: secret]");
  });

  test("valid sibling .svelka alias resolves to canonical .nakata, while absent alias preserves legacy path", () => {
    const fallback = home();
    expect(lessonLearningPaths(fallback).root).toBe(join(fallback, ".svelka", "learning", "lessons"));
    lesson(fallback, "legacy");
    const path = home();
    mkdirSync(join(path, ".nakata"));
    symlinkSync(".nakata", join(path, ".svelka"));
    expect(lessonLearningPaths(path).root).toBe(join(path, ".nakata", "learning", "lessons"));
    lesson(path, "canonical");
    expect(listAgentLessons(path).map((r) => r.name)).toEqual(["canonical"]);
  });

  test("non-sibling and dangling aliases fail closed", () => {
    for (const target of ["other-state", "nonexistent-state"]) {
      const path = home();
      if (target === "other-state") mkdirSync(join(path, target));
      symlinkSync(target, join(path, ".svelka"));
      expect(() => lesson(path, "refuse-alias")).toThrow(/symlink/);
    }
  });

  test("state descendants, telemetry and record symlinks are rejected without overwriting target", () => {
    for (const component of ["learning", "lessons", "records", "archive", "telemetry.jsonl"]) {
      const path = home();
      const paths = lessonLearningPaths(path);
      const outside = join(path, "untouched.txt");
      writeFileSync(outside, "safe");
      const target = component === "telemetry.jsonl"
        ? paths.telemetry
        : component === "learning" ? join(path, ".svelka", "learning")
        : component === "lessons" ? paths.root
        : join(paths.root, component);
      mkdirSync(join(target, ".."), { recursive: true });
      symlinkSync(outside, target);
      expect(() => lesson(path, "refuse-" + component.replace(".", "-"))).toThrow(/symlink/);
      expect(readFileSync(outside, "utf8")).toBe("safe");
    }
    const path = home();
    lesson(path, "record-link");
    const outside = join(path, "out.txt");
    writeFileSync(outside, "safe");
    rmSync(metadata(path, "record-link"));
    symlinkSync(outside, metadata(path, "record-link"));
    expect(() => recordLessonUse({ home: path, name: "record-link", success: true })).toThrow(/symlink/);
    expect(readFileSync(outside, "utf8")).toBe("safe");
  });

  test("concurrent real Bun child processes cannot lose outcomes or injection counts", async () => {
    const path = home();
    lesson(path, "concurrent");
    const workers = 6;
    const iterations = 12;
    const modulePath = join(import.meta.dir, "auto-lesson.ts");
    const childSource = 'import { recordLessonUse, recordLessonInjection } from ' +
      JSON.stringify(modulePath) +
      '; const home = process.env.GEN014_HOME; for (let i = 0; i < ' + iterations +
      '; i++) { recordLessonUse({ home, name: "concurrent", success: true }); ' +
      'recordLessonInjection({ home, name: "concurrent" }); }';
    const processes = Array.from({ length: workers }, () => Bun.spawn({
      cmd: [process.execPath, "-e", childSource],
      env: { ...process.env, GEN014_HOME: path },
      stdout: "pipe", stderr: "pipe",
    }));
    const exits = await Promise.all(processes.map(async (proc) => ({
      exitCode: await proc.exited,
      stderr: await new Response(proc.stderr).text(),
    })));
    expect(exits).toEqual(Array.from({ length: workers }, () => ({ exitCode: 0, stderr: "" })));
    const [record] = listAgentLessons(path);
    expect(record.useCount).toBe(workers * iterations);
    expect(record.successCount).toBe(workers * iterations);
    expect(record.injectionCount).toBe(workers * iterations);
    expect(record.recentUses).toHaveLength(ROLLING_WINDOW);
    const telemetry = readFileSync(lessonLearningPaths(path).telemetry, "utf8").trim().split("\n");
    expect(telemetry).toHaveLength(1 + 2 * workers * iterations);
    expect(telemetry.every((line) => Boolean(JSON.parse(line)))).toBe(true);
    expect(readdirSync(lessonLearningPaths(path).records)).toEqual(["concurrent.json"]);
  }, 30000);
});