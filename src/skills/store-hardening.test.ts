import { describe, expect, test } from "bun:test";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  archiveAgentSkill, createAgentSkill, createSkillFromVerifiedEpisode,
  listAgentSkills, listAgentSkillsReadOnly, primeAgentSkillsReadOnly,recordSkillUse, restoreAgentSkill, skillLearningPaths,
} from "./store.ts";
import { loadSkills, parseFrontmatter } from "./loader.ts";

const homeTemp = () => mkdtempSync(join(tmpdir(), "nakata-skill-hardening-"));
const provenance = (id = "episode-1") => ({ episodeId: id, outcome: "VERIFIED" as const, checks: ["bun test"] });
const create = (home: string, name = "good") =>
  createAgentSkill({ home, name, description: "Reliable workflow", body: "Run checks", provenance: provenance() });
const episode = (id: string) => ({
  episodeId: id,
  outcome: "VERIFIED",
  mutations: [{ path: "<workspace>/src/app.ts", kind: "modified" }],
  checks: [{ name: "bun test", status: "passed", required: true, durationMs: 1 }],
  toolTrace: [],
}) as never;

describe("agent skill store security and concurrency regressions", () => {
  test("canonical .svelka sibling alias works and legacy path remains unchanged", () => {
    const home = homeTemp();
    const oldHome = homeTemp();
    try {
      mkdirSync(join(home, ".nakata"));
      symlinkSync(".nakata", join(home, ".svelka"), "dir");
      expect(skillLearningPaths(home).root).toBe(join(home, ".nakata", "learning"));
      const created = create(home);
      expect(created.path).toBe(join(home, ".nakata", "skills", "good", "SKILL.md"));
      expect(listAgentSkills(home)).toHaveLength(1);
      expect(loadSkills(home).find((x) => x.path === created.path)?.name).toBe("good");
      expect(skillLearningPaths(oldHome).root).toBe(join(oldHome, ".svelka", "learning"));
      expect(create(oldHome).created).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(oldHome, { recursive: true, force: true });
    }
  });

  test("non-sibling and dangling state aliases fail closed without writing to destination", () => {
    for (const dangling of [false, true]) {
      const home = homeTemp();
      const external = homeTemp();
      try {
        const dest = dangling ? join(home, "missing") : external;
        writeFileSync(join(external, "sentinel"), "unchanged");
        symlinkSync(dest, join(home, ".svelka"), "dir");
        expect(() => create(home)).toThrow(/symlink/);
        expect(() => listAgentSkills(home)).toThrow(/symlink/);
        expect(() => listAgentSkillsReadOnly(home)).toThrow(/symlink/);
        expect(() => primeAgentSkillsReadOnly(home)).toThrow(/symlink/);
        expect(readFileSync(join(external, "sentinel"), "utf8")).toBe("unchanged");
        expect(existsSync(join(external, "learning"))).toBe(false);
      } finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(external, { recursive: true, force: true });
      }
    }
  });

  test("every store component and leaf symlink is refused, including read-only access", () => {
    const keys = ["learning", "skills", "records", "archive", "backup", "telemetry", "lock", "record", "name", "markdown"];
    for (const key of keys) {
      const home = homeTemp();
      try {
        const skill = create(home);
        const paths = skillLearningPaths(home);
        const state = join(home, ".svelka");
        const locations: Record<string, string> = {
          learning: paths.root, skills: join(state, "skills"), records: paths.records,
          archive: paths.archive, backup: paths.backup, telemetry: paths.telemetry,
          lock: join(paths.root, ".skills.lock"), record: join(paths.records, "good.json"),
          name: join(state, "skills", "good"), markdown: skill.path,
        };
        const location = locations[key]!;
        const real = location + ".real";
        if (existsSync(location)) renameSync(location, real);
        else writeFileSync(real, "preserved");
        symlinkSync(real, location);
        const before = statSync(real).isFile() ? readFileSync(real, "utf8") : null;
        expect(() => createAgentSkill({
          home, name: "good", description: "Duplicate", body: "x", provenance: provenance(),
        })).toThrow(/symlink/);
        expect(() => recordSkillUse({ home, name: "good", success: true })).toThrow(/symlink/);
        expect(() => listAgentSkillsReadOnly(home)).toThrow(/symlink/);
        expect(() => primeAgentSkillsReadOnly(home)).toThrow(/symlink/);
        expect(() => listAgentSkills(home)).toThrow(/symlink/);
        if (before !== null) expect(readFileSync(real, "utf8")).toBe(before);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    }
  });

  test("archive never copies nested symlinks or modifies their destinations", () => {
    const home = homeTemp();
    const external = homeTemp();
    try {
      create(home);
      writeFileSync(join(external, "sentinel"), "preserved");
      symlinkSync(join(external, "sentinel"), join(home, ".svelka", "skills", "good", "evil"));
      expect(() => archiveAgentSkill({ home, name: "good" })).toThrow(/symlink/);
      expect(readFileSync(join(external, "sentinel"), "utf8")).toBe("preserved");
      expect(existsSync(join(home, ".svelka", "skills", "good", "SKILL.md"))).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(external, { recursive: true, force: true });
    }
  });

  test("secrets in metadata and skill body are redacted; episodeId cannot inject frontmatter", () => {
    const home = homeTemp();
    try {
      const secrets = [
        "Authorization: Bearer short_token-abc",
        "AKIAABCDEFGHIJKLMNOP",
        "ghp_" + "a".repeat(36),
        "github_pat_" + "a".repeat(70),
        "xoxb-" + "a".repeat(20),
        "AIza" + "a".repeat(35),
        "sk_live_" + "a".repeat(24),
        "sk-" + "a".repeat(24),
        "eyJaaaaaaaaaa.bbbbbbbbbb.cccccccccc",
        "-----BEGIN PRIVATE KEY-----\nAAAAABBBBB\n-----END PRIVATE KEY-----",
      ];
      const id = "ep-clean\r\nname: injected-skill\n" + secrets[0];
      const skill = createAgentSkill({
        home, name: "secure-skill", description: "Review " + secrets.join(" "),
        body: "Credential scan:\n" + secrets.join("\n"),
        provenance: { episodeId: id, outcome: "VERIFIED", checks: secrets, mutations: secrets },
      });
      const metadata = readFileSync(join(skillLearningPaths(home).records, "secure-skill.json"), "utf8");
      const markdown = readFileSync(skill.path, "utf8");
      for (const secret of secrets) {
        expect(metadata).not.toContain(secret);
        expect(markdown).not.toContain(secret);
      }
      const fields = parseFrontmatter(markdown).fields;
      expect(fields.name).toBe("secure-skill");
      expect(fields.description).not.toContain("\n");
      expect(fields.provenance_episode).not.toContain("\n");
      expect(fields.provenance_episode).not.toContain("Authorization: Bearer");
      expect(loadSkills(home).find((x) => x.path === skill.path)?.name).toBe("secure-skill");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("missing or malformed metadata refuses duplicate creation with a controlled error", () => {
    for (const content of [null, "{broken", "{}"]) {
      const home = homeTemp();
      try {
        const skill = create(home);
        const metadata = join(skillLearningPaths(home).records, "good.json");
        if (content === null) rmSync(metadata);
        else writeFileSync(metadata, content);
        expect(() => create(home)).toThrow(/metadata missing or invalid/);
        expect(readFileSync(skill.path, "utf8")).toContain("name: good");
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    }
  });

  test("restore uses exact name and numeric timestamp/pid, and missing archives give clean errors", () => {
    const home = homeTemp();
    try {
      const archive = skillLearningPaths(home).archive;
      expect(() => restoreAgentSkill({ home, name: "foo" })).toThrow("archived agent skill not found: foo");
      const unrelated = join(archive, "foo-bar-999-9");
      mkdirSync(unrelated, { recursive: true });
      writeFileSync(join(unrelated, "SKILL.md"), "wrong-prefix");
      expect(() => restoreAgentSkill({ home, name: "foo" })).toThrow("archived agent skill not found: foo");
      for (const [entry, payload] of [
        ["foo-9-99", "old"],
        ["foo-10-2", "newer"],
        ["foo-10-5", "newest"],
      ]) {
        const dir = join(archive, entry);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "SKILL.md"), payload);
      }
      const restored = restoreAgentSkill({ home, name: "foo" });
      expect(restored.restored).toBe(true);
      expect(readFileSync(join(restored.path, "SKILL.md"), "utf8")).toBe("newest");
      expect(existsSync(join(archive, "foo-bar-999-9"))).toBe(true);
      expect(() => restoreAgentSkill({ home, name: "absent" })).toThrow("archived agent skill not found: absent");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("archived records do not suppress new active skills with the same mutation set", () => {
    const home = homeTemp();
    try {
      const a = createSkillFromVerifiedEpisode({ home, episode: episode("ep-a"), taskContext: "Update verified API gate" })!;
      expect(a.created).toBe(true);
      archiveAgentSkill({ home, name: a.record.name });
      const b = createSkillFromVerifiedEpisode({ home, episode: episode("ep-b"), taskContext: "Update verified API gate" })!;
      expect(b.created).toBe(true);
      expect(b.record.name).not.toBe(a.record.name);
      const c = createSkillFromVerifiedEpisode({ home, episode: episode("ep-c"), taskContext: "Update verified API gate" })!;
      expect(c.created).toBe(false);
      expect(c.record.evidenceCount).toBe(2);
      expect(c.record.supportingEpisodeIds).toEqual(["ep-b", "ep-c"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("real Bun workers serialize outcome/injection increments and append telemetry", async () => {
    const home = homeTemp();
    try {
      create(home, "counter");
      const moduleUrl = new URL("./store.ts", import.meta.url).href;
      const code =
        "import { recordSkillUse, recordSkillInjection } from " + JSON.stringify(moduleUrl) + ";\n" +
        "const home = " + JSON.stringify(home) + ";\n" +
        "for (let i = 0; i < 12; i++) {" +
        " recordSkillUse({home,name:'counter',success:true});" +
        " recordSkillInjection({home,name:'counter',executionId:'worker'}); }\n";
      const procs = Array.from({ length: 4 }, () => Bun.spawn({
        cmd: [process.execPath, "-e", code], stdout: "pipe", stderr: "pipe",
      }));
      const results = await Promise.all(procs.map(async (proc) => ({
        exit: await proc.exited,
        error: await new Response(proc.stderr).text(),
      })));
      expect(results).toEqual(Array.from({ length: 4 }, () => ({ exit: 0, error: "" })));
      const record = listAgentSkills(home)[0]!;
      expect(record.useCount).toBe(48);
      expect(record.successCount).toBe(48);
      expect(record.injectionCount).toBe(48);
      const paths = skillLearningPaths(home);
      expect(readFileSync(paths.telemetry, "utf8").trim().split("\n")).toHaveLength(96);
      expect(statSync(join(paths.records, "counter.json")).mode & 0o777).toBe(0o600);
      expect(statSync(paths.telemetry).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("parallel verified episodes retain every supporting ID without duplicate evidence", async () => {
    const home = homeTemp();
    try {
      const moduleUrl = new URL("./store.ts", import.meta.url).href;
      const procs = Array.from({ length: 5 }, (_, i) => {
        const code =
          "import { createSkillFromVerifiedEpisode } from " + JSON.stringify(moduleUrl) + ";\n" +
          "createSkillFromVerifiedEpisode({home:" + JSON.stringify(home) +
          ",taskContext:'Repair API gateway',episode:" +
          JSON.stringify({ episodeId: "ep-" + i, outcome: "VERIFIED",
            mutations: [{ path: "<workspace>/src/same.ts", kind: "modified" }],
            checks: [{ name: "bun test", status: "passed", required: true, durationMs: 1 }], toolTrace: [] }) +
          "});\n";
        return Bun.spawn({ cmd: [process.execPath, "-e", code], stdout: "pipe", stderr: "pipe" });
      });
      const results = await Promise.all(procs.map(async (proc) => ({
        exit: await proc.exited,
        error: await new Response(proc.stderr).text(),
      })));
      expect(results).toEqual(Array.from({ length: 5 }, () => ({ exit: 0, error: "" })));
      const records = listAgentSkills(home);
      expect(records).toHaveLength(1);
      expect(records[0]!.evidenceCount).toBe(5);
      expect(new Set(records[0]!.supportingEpisodeIds)).toEqual(
        new Set(["ep-0", "ep-1", "ep-2", "ep-3", "ep-4"]),
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
