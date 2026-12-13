import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  archiveAgentSkill,
  createAgentSkill,
  createSkillFromVerifiedEpisode,
  distillVerifiedRunbook,
  injectableAgentSkills,
  isNoiseMutationPath,
  listAgentSkills,
  normalizeRunbookPath,
  parseAgentSkillInjectionMode,
  recordSkillUse,
  restoreAgentSkill,
  skillLearningPaths,
} from "./store.ts";
import { loadSkills } from "./loader.ts";

describe("agent skill learning store", () => {
  test("creates a redacted agent skill and records usage", () => {
    const root = mkdtempSync(join(tmpdir(), "svelka-agent-skills-"));
    try {
      const created = createAgentSkill({
        home: root,
        name: "verified-release-flow",
        description: "Run the verified release flow",
        body: "1. Run `bun test`.\n2. Run `bun run typecheck`.\n3. Inspect the diff.",
        provenance: { episodeId: "ep-1", outcome: "VERIFIED", checks: ["bun test"] },
      });
      expect(created.created).toBe(true);
      expect(readFileSync(created.path, "utf8")).toContain("created_by: agent");
      recordSkillUse({ home: root, name: "verified-release-flow", success: true });
      expect(listAgentSkills(root)[0]).toMatchObject({
        name: "verified-release-flow",
        useCount: 1,
        successCount: 1,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("archives with backup and restores without touching user skills", () => {    const root = mkdtempSync(join(tmpdir(), "svelka-agent-skills-"));
    try {
      createAgentSkill({
        home: root,
        name: "old-flow",
        description: "Old verified flow",
        body: "Keep the tested order.",
        provenance: { episodeId: "ep-2", outcome: "VERIFIED", checks: [] },
      });
      const userDir = join(root, ".svelka", "skills", "user-owned");
      const { mkdirSync } = require("node:fs");
      mkdirSync(userDir, { recursive: true });
      writeFileSync(join(userDir, "SKILL.md"), "---\nname: user-owned\n---\nkeep\n");
      const archived = archiveAgentSkill({ home: root, name: "old-flow" });
      expect(archived.backupPath).toBeTruthy();
      expect(readdirSync(skillLearningPaths(root).archive).some((f) => f.startsWith("old-flow-"))).toBe(true);
      expect(restoreAgentSkill({ home: root, name: "old-flow" }).restored).toBe(true);
      expect(readFileSync(join(userDir, "SKILL.md"), "utf8")).toContain("keep");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("refuses to persist a skill with only scratch-file mutations and no reusable check", () => {
    const root = mkdtempSync(join(tmpdir(), "svelka-agent-skills-"));
    try {
      const created = createSkillFromVerifiedEpisode({
        home: root,
        episode: {
          episodeId: "ep-scratch-0001",
          outcome: "VERIFIED",
          mutations: [{ path: "<workspace>/amazon_log.txt", kind: "modified" }],
          checks: [],
          toolTrace: [],
        } as never,
      });
      expect(created).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("OS and shell housekeeping files never make a learned skill", () => {
    const root = mkdtempSync(join(tmpdir(), "svelka-agent-skills-"));
    try {
      for (const p of ["<workspace>/.DS_Store", "<workspace>/.zsh_history", "<workspace>/.zcompdump-mac-5.9", "<workspace>/Library/Caches/x", "<workspace>/a/node_modules/b.js"]) {
        expect(isNoiseMutationPath(p)).toBe(true);
      }
      expect(isNoiseMutationPath("<workspace>/src/DS_Store.ts")).toBe(false);
      const created = createSkillFromVerifiedEpisode({
        home: root,
        taskContext: "Say hello",
        episode: {
          episodeId: "ep-noise-0001",
          outcome: "VERIFIED",
          mutations: [
            { path: "<workspace>/.DS_Store", kind: "modified" },
            { path: "<workspace>/.zsh_history", kind: "modified" },
          ],
          checks: [{ name: "bun test", status: "passed", required: true, durationMs: 1 }],
          toolTrace: [],
        } as never,
      });
      expect(created).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("persists a skill with a clean reusable check even alongside scratch files", () => {
    const root = mkdtempSync(join(tmpdir(), "svelka-agent-skills-"));
    try {
      const created = createSkillFromVerifiedEpisode({
        home: root,
			taskContext: "Repair the repository verification gate",
        episode: {
          episodeId: "ep-clean-0001",
          outcome: "VERIFIED",
          mutations: [{ path: "<workspace>/src/gate.ts", kind: "modified" }],
          checks: [{ name: "bun test", status: "passed", required: true, durationMs: 1 }],
          toolTrace: [],
        } as never,
      });
      expect(created?.created).toBe(true);
      const body = readFileSync(created!.path, "utf8");
      expect(body).toContain("Required checks that passed");
		expect(body).toContain("Repair the repository verification gate");
      expect(body).not.toContain("&&");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

	test("round-trips multiline task context without injecting skill frontmatter", () => {
		const root = mkdtempSync(join(tmpdir(), "svelka-agent-skills-"));
		try {
			const created = createSkillFromVerifiedEpisode({
				home: root,
				taskContext: "Repair API:\nname: injected-name\npreserve quoted context",
				episode: {
					episodeId: "ep-frontmatter-roundtrip",
					outcome: "VERIFIED",
					mutations: [{ path: "<workspace>/src/api.ts", kind: "modified" }],
					checks: [{ name: "bun test", status: "passed", required: true, durationMs: 1 }],
					toolTrace: [],
				} as never,
			});
			const loaded = loadSkills(root).find((skill) => skill.path === created?.path);
			expect(loaded?.name).toBe(created?.record.name);
			expect(loaded?.description).toBe(
				"Verified evidence for: Repair API: name: injected-name preserve quoted context",
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

  test("does not spawn a duplicate skill for the same mutation path set", () => {
    const root = mkdtempSync(join(tmpdir(), "svelka-agent-skills-"));
    try {
      const first = createSkillFromVerifiedEpisode({
        home: root,
			taskContext: "Repair the repository verification gate",
        episode: {
          episodeId: "ep-dup-a-0001",
          outcome: "VERIFIED",
          mutations: [{ path: "<workspace>/src/gate.ts", kind: "modified" }],
          checks: [{ name: "bun test", status: "passed", required: true, durationMs: 1 }],
          toolTrace: [],
        } as never,
      });
      const second = createSkillFromVerifiedEpisode({
        home: root,
			taskContext: "Repair the repository verification gate",
        episode: {
          episodeId: "ep-dup-b-0002",
          outcome: "VERIFIED",
          mutations: [{ path: "<workspace>/src/gate.ts", kind: "modified" }],
          checks: [{ name: "bun test", status: "passed", required: true, durationMs: 1 }],
          toolTrace: [],
        } as never,
      });
      expect(first?.created).toBe(true);
      expect(second?.created).toBe(false);
      expect(first!.record.name).toBe(second!.record.name);
      expect(second!.record.evidenceCount).toBe(2);
      expect(second!.record.supportingEpisodeIds).toEqual(["ep-dup-a-0001", "ep-dup-b-0002"]);
      expect(listAgentSkills(root)).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

	test("does not mint a generic skill without task context", () => {
		const root = mkdtempSync(join(tmpdir(), "svelka-agent-skills-"));
		try {
			const created = createSkillFromVerifiedEpisode({
				home: root,
				episode: {
					episodeId: "ep-no-task",
					outcome: "VERIFIED",
					mutations: [{ path: "<workspace>/src/gate.ts", kind: "modified" }],
					checks: [{ name: "bun test", status: "passed", required: true, durationMs: 1 }],
					toolTrace: [],
				} as never,
			});
			expect(created).toBeNull();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("does not mint a task-specific skill without a passed check", () => {
		const root = mkdtempSync(join(tmpdir(), "svelka-agent-skills-"));
		try {
			const created = createSkillFromVerifiedEpisode({
				home: root,
				taskContext: "Repair the repository verification gate",
				episode: {
					episodeId: "ep-no-check",
					outcome: "VERIFIED",
					mutations: [{ path: "<workspace>/src/gate.ts", kind: "modified" }],
					checks: [],
					toolTrace: [],
				} as never,
			});
			expect(created).toBeNull();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
	test("reinforced injection requires repeated evidence and filters harmful skills", () => {
		const base = {
			name: "workflow", description: "verified workflow", createdAt: "x", lastUsedAt: "x",
			useCount: 0, successCount: 0, failureCount: 0, injectionCount: 0, lastInjectedAt: null,
			provenance: { episodeId: "ep", outcome: "VERIFIED" as const, checks: ["test"] },
			evidenceCount: 1, supportingEpisodeIds: ["ep"],
		};
		const reinforced = { ...base, name: "reinforced", evidenceCount: 2, supportingEpisodeIds: ["ep", "ep2"] };
		const harmful = { ...reinforced, name: "harmful", useCount: 4, successCount: 1, failureCount: 3 };
		expect(parseAgentSkillInjectionMode(undefined)).toBe("legacy");
		expect(parseAgentSkillInjectionMode(" reinforced ")).toBe("reinforced");
		expect(() => parseAgentSkillInjectionMode("auto")).toThrow("INVALID_SKILL_EVIDENCE_MODE");
		expect(injectableAgentSkills([base, reinforced, harmful] as never, "reinforced").map((x) => x.name)).toEqual(["reinforced"]);
	});

});

test("duplicate path evidence without a reusable check does not reinforce a skill", () => {
	const root = mkdtempSync(join(tmpdir(), "svelka-agent-skills-"));
	try {
		const first = createSkillFromVerifiedEpisode({
			home: root,
			taskContext: "Repair the repository verification gate",
			episode: {
				episodeId: "ep-checked",
				outcome: "VERIFIED",
				mutations: [{ path: "<workspace>/src/gate.ts", kind: "modified" }],
				checks: [{ name: "bun test", status: "passed", required: true, durationMs: 1 }],
				toolTrace: [],
			} as never,
		});
		expect(first?.record.evidenceCount).toBe(1);
		const ignored = createSkillFromVerifiedEpisode({
			home: root,
			taskContext: "Repair the repository verification gate",
			episode: {
				episodeId: "ep-no-check-second",
				outcome: "VERIFIED",
				mutations: [{ path: "<workspace>/src/gate.ts", kind: "modified" }],
				checks: [],
				toolTrace: [],
			} as never,
		});
		expect(ignored).toBeNull();
		expect(listAgentSkills(root)[0]?.evidenceCount).toBe(1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("RSR runbook distillation and leakage gate (arXiv:2610.22192 Eq. 2) strips errored retries, collapses consecutive tools, and blocks /tmp or worktree leakage", () => {
	const root = mkdtempSync(join(tmpdir(), "svelka-agent-skills-rsr-"));
	try {
		// Leakage paths (/tmp, .svelka/worktrees, .nakata/worktrees) are rejected
		expect(isNoiseMutationPath("/tmp/scratch-output.json")).toBe(true);
		expect(isNoiseMutationPath("/private/tmp/debug.log")).toBe(true);
		expect(isNoiseMutationPath("<workspace>/.svelka/worktrees/wt-1/src/a.ts")).toBe(true);
		expect(isNoiseMutationPath("<workspace>/.nakata/worktrees/wt-1/src/a.ts")).toBe(true);

		const leakedOnly = createSkillFromVerifiedEpisode({
			home: root,
			taskContext: "Write temporary scratch artifact",
			episode: {
				episodeId: "ep-leak-only",
				outcome: "VERIFIED",
				mutations: [{ path: "/tmp/scratch.txt", kind: "added" }],
				checks: [{ name: "bun test", status: "passed", required: true, durationMs: 1 }],
				toolTrace: [],
			} as never,
		});
		expect(leakedOnly).toBeNull();

		// Host path normalization and noisy trace collapsing
		expect(normalizeRunbookPath("/Users/alice/my-repo/src/auth/login.ts")).toBe(
			"<workspace>/src/auth/login.ts",
		);
		const runbook = distillVerifiedRunbook(
			[
				{ sequence: 1, name: "Read", inputHash: "1", resultHash: "1", isError: false, durationMs: 1 },
				{ sequence: 2, name: "Read", inputHash: "2", resultHash: "2", isError: false, durationMs: 1 },
				{ sequence: 3, name: "Edit", inputHash: "3", resultHash: "3", isError: false, durationMs: 1 },
				{ sequence: 4, name: "Bash", inputHash: "4", resultHash: "4", isError: true, durationMs: 1 },
				{ sequence: 5, name: "Edit", inputHash: "5", resultHash: "5", isError: false, durationMs: 1 },
				{ sequence: 6, name: "Bash", inputHash: "6", resultHash: "6", isError: false, durationMs: 1 },
			],
			["<workspace>/src/auth/login.ts"],
			["bun test"],
		);
		expect(runbook).toBe(
			"Verified runbook: Read -> Edit -> Bash -> Mutate (<workspace>/src/auth/login.ts) -> Verify (bun test).",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
