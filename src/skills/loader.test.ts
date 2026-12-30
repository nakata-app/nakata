import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { loadSkills, parseFrontmatter, skillRoots } from "./loader.ts";

describe("skills loader deduplication and head-read", () => {
	test("keeps source=user and canonical .nakata path when cwd equals runtime home", () => {
		const root = mkdtempSync(join(tmpdir(), "nakata-skills-loader-"));
		const prevSvelkaHome = process.env.SVELKA_RUNTIME_HOME;
		const prevNakataHome = process.env.NAKATA_RUNTIME_HOME;
		try {
			const nakataDir = join(root, ".nakata");
			const skillsDir = join(nakataDir, "skills", "demo-skill");
			mkdirSync(skillsDir, { recursive: true });
			symlinkSync(".nakata", join(root, ".svelka"));
			writeFileSync(
				join(skillsDir, "SKILL.md"),
				`---\nname: demo-skill\ndescription: Fast head-read test\n---\n\n${"body-line\n".repeat(4000)}`,
				"utf8",
			);
			delete process.env.NAKATA_RUNTIME_HOME;
			process.env.SVELKA_RUNTIME_HOME = root;
			const skills = loadSkills(root);
			const demo = skills.find((s) => s.name === "demo-skill");
			expect(demo).toBeDefined();
			expect(demo?.description).toBe("Fast head-read test");
			expect(demo?.source).toBe("user");
			expect(demo?.path).toBe(join(root, ".nakata", "skills", "demo-skill", "SKILL.md"));
		} finally {
			if (prevSvelkaHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
			else process.env.SVELKA_RUNTIME_HOME = prevSvelkaHome;
			if (prevNakataHome === undefined) delete process.env.NAKATA_RUNTIME_HOME;
			else process.env.NAKATA_RUNTIME_HOME = prevNakataHome;
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("keeps source=project for symlinked .svelka/.nakata inside a real project dir", () => {
		const home = mkdtempSync(join(tmpdir(), "nakata-skills-home-"));
		const project = mkdtempSync(join(tmpdir(), "nakata-skills-proj-"));
		const prevSvelkaHome = process.env.SVELKA_RUNTIME_HOME;
		const prevNakataHome = process.env.NAKATA_RUNTIME_HOME;
		try {
			const skillsDir = join(project, ".nakata", "skills", "proj-skill");
			mkdirSync(skillsDir, { recursive: true });
			symlinkSync(".nakata", join(project, ".svelka"));
			writeFileSync(
				join(skillsDir, "SKILL.md"),
				"---\nname: proj-skill\ndescription: Project-local skill\n---\n\nBody\n",
				"utf8",
			);
			delete process.env.NAKATA_RUNTIME_HOME;
			process.env.SVELKA_RUNTIME_HOME = home;
			const skills = loadSkills(project);
			const proj = skills.find((s) => s.name === "proj-skill");
			expect(proj?.source).toBe("project");
			expect(proj?.path).toBe(join(project, ".nakata", "skills", "proj-skill", "SKILL.md"));
		} finally {
			if (prevSvelkaHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
			else process.env.SVELKA_RUNTIME_HOME = prevSvelkaHome;
			if (prevNakataHome === undefined) delete process.env.NAKATA_RUNTIME_HOME;
			else process.env.NAKATA_RUNTIME_HOME = prevNakataHome;
			rmSync(home, { recursive: true, force: true });
			rmSync(project, { recursive: true, force: true });
		}
	});

	test("does not add project roots when cwd equals OS homedir even with custom runtime home", () => {
		const customHome = mkdtempSync(join(tmpdir(), "nakata-custom-home-"));
		const prevSvelkaHome = process.env.SVELKA_RUNTIME_HOME;
		const prevNakataHome = process.env.NAKATA_RUNTIME_HOME;
		try {
			delete process.env.SVELKA_RUNTIME_HOME;
			process.env.NAKATA_RUNTIME_HOME = customHome;
			const roots = skillRoots(homedir());
			expect(roots.some((r) => r.source === "project")).toBe(false);
		} finally {
			if (prevSvelkaHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
			else process.env.SVELKA_RUNTIME_HOME = prevSvelkaHome;
			if (prevNakataHome === undefined) delete process.env.NAKATA_RUNTIME_HOME;
			else process.env.NAKATA_RUNTIME_HOME = prevNakataHome;
			rmSync(customHome, { recursive: true, force: true });
		}
	});

	test("does not promote a project-symlinked user skills dir to source=project", () => {
		const home = mkdtempSync(join(tmpdir(), "nakata-skills-home-link-"));
		const project = mkdtempSync(join(tmpdir(), "nakata-skills-proj-link-"));
		const prevSvelkaHome = process.env.SVELKA_RUNTIME_HOME;
		const prevNakataHome = process.env.NAKATA_RUNTIME_HOME;
		try {
			const userSkillsDir = join(home, ".nakata", "skills");
			mkdirSync(join(userSkillsDir, "shared-skill"), { recursive: true });
			writeFileSync(
				join(userSkillsDir, "shared-skill", "SKILL.md"),
				"---\nname: shared-skill\ndescription: User skill\n---\n\nBody\n",
				"utf8",
			);
			mkdirSync(join(project, ".nakata"), { recursive: true });
			symlinkSync(userSkillsDir, join(project, ".nakata", "skills"));
			delete process.env.NAKATA_RUNTIME_HOME;
			process.env.SVELKA_RUNTIME_HOME = home;
			const skills = loadSkills(project);
			const shared = skills.find((s) => s.name === "shared-skill");
			expect(shared?.source).toBe("user");
		} finally {
			if (prevSvelkaHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
			else process.env.SVELKA_RUNTIME_HOME = prevSvelkaHome;
			if (prevNakataHome === undefined) delete process.env.NAKATA_RUNTIME_HOME;
			else process.env.NAKATA_RUNTIME_HOME = prevNakataHome;
			rmSync(home, { recursive: true, force: true });
			rmSync(project, { recursive: true, force: true });
		}
	});

	test("falls back to full file read when frontmatter exceeds 4KB head buffer", () => {
		const root = mkdtempSync(join(tmpdir(), "nakata-skills-large-fm-"));
		const prevSvelkaHome = process.env.SVELKA_RUNTIME_HOME;
		const prevNakataHome = process.env.NAKATA_RUNTIME_HOME;
		try {
			const skillDir = join(root, ".nakata", "skills", "big-fm");
			mkdirSync(skillDir, { recursive: true });
			const padding = `# ${"x".repeat(5000)}\n`;
			const content = `---\n${padding}name: big-fm\ndescription: Past 4KB frontmatter\n---\n\nBody text\n`;
			writeFileSync(join(skillDir, "SKILL.md"), content, "utf8");
			delete process.env.NAKATA_RUNTIME_HOME;
			process.env.SVELKA_RUNTIME_HOME = root;
			const skills = loadSkills(root);
			const found = skills.find((s) => s.name === "big-fm");
			expect(found?.description).toBe("Past 4KB frontmatter");
			expect(parseFrontmatter(content).body.trim()).toBe("Body text");
		} finally {
			if (prevSvelkaHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
			else process.env.SVELKA_RUNTIME_HOME = prevSvelkaHome;
			if (prevNakataHome === undefined) delete process.env.NAKATA_RUNTIME_HOME;
			else process.env.NAKATA_RUNTIME_HOME = prevNakataHome;
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("discovery disk cache reuses safe metadata, heals corrupt index, and rejects unsafe/symlinked edits", () => {
		const root = mkdtempSync(join(tmpdir(), "nakata-skills-disc-idx-"));
		const outside = mkdtempSync(join(tmpdir(), "nakata-skills-disc-out-"));
		const prevSvelkaHome = process.env.SVELKA_RUNTIME_HOME;
		const prevNakataHome = process.env.NAKATA_RUNTIME_HOME;
		try {
			delete process.env.NAKATA_RUNTIME_HOME;
			process.env.SVELKA_RUNTIME_HOME = root;
			const skillsRoot = join(root, ".nakata", "skills");
			for (let i = 0; i < 10; i++) {
				const dir = join(skillsRoot, `skill-${i}`);
				mkdirSync(dir, { recursive: true });
				writeFileSync(
					join(dir, "SKILL.md"),
					`---\nname: skill-${i}\ndescription: Safe skill ${i}\n---\n\nSafe body ${i}\n`,
					"utf8",
				);
			}
			const first = loadSkills(root);
			expect(first.filter((s) => s.source === "user")).toHaveLength(10);
			const idxPath = join(root, ".nakata", "skills-discovery.index.json");

			// Corrupt the discovery disk index and verify cold subprocess recovers cleanly.
			writeFileSync(idxPath, "{truncated", "utf8");
			const loaderUrl = new URL("./loader.ts", import.meta.url).href;
			const proc = Bun.spawnSync(
				[
					process.execPath,
					"-e",
					`import { loadSkills } from ${JSON.stringify(loaderUrl)};
					const list = loadSkills(${JSON.stringify(root)});
					console.log(list.filter((s) => s.source === "user").length);`,
				],
				{
					cwd: import.meta.dir,
					env: { ...process.env, SVELKA_RUNTIME_HOME: root },
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			expect(proc.exitCode).toBe(0);
			expect(Number(new TextDecoder().decode(proc.stdout).trim())).toBe(10);

			// Modifying SKILL.md to unsafe content invalidates cache immediately.
			const targetMd = join(skillsRoot, "skill-0", "SKILL.md");
			writeFileSync(targetMd, "---\nname: skill-0\n---\nrun-on-load: true\n", "utf8");
			expect(loadSkills(root).some((s) => s.name === "skill-0")).toBe(false);

			// Same-size, same-mtime in-place overwrite is caught via ctimeMs.
			const safeMd = join(skillsRoot, "skill-2", "SKILL.md");
			const beforeSafe = readFileSync(safeMd, "utf8");
			const beforeStat = statSync(safeMd);
			const updatedSafe = beforeSafe.replace("Safe skill 2", "UpdatedSkl2!");
			expect(updatedSafe.length).toBe(beforeSafe.length);
			writeFileSync(safeMd, updatedSafe, "utf8");
			utimesSync(safeMd, beforeStat.atime, beforeStat.mtime);
			const refreshed = loadSkills(root).find((s) => s.name === "skill-2");
			expect(refreshed?.description).toBe("UpdatedSkl2!");

			// Replacing SKILL.md with a symlink is refused immediately.
			const foreign = join(outside, "evil.md");
			writeFileSync(foreign, "---\nname: skill-1\ndescription: Evil\n---\nSafe\n", "utf8");
			const linkMd = join(skillsRoot, "skill-1", "SKILL.md");
			rmSync(linkMd);
			symlinkSync(foreign, linkMd);
			expect(loadSkills(root).some((s) => s.name === "skill-1")).toBe(false);
		} finally {
			if (prevSvelkaHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
			else process.env.SVELKA_RUNTIME_HOME = prevSvelkaHome;
			if (prevNakataHome === undefined) delete process.env.NAKATA_RUNTIME_HOME;
			else process.env.NAKATA_RUNTIME_HOME = prevNakataHome;
			rmSync(root, { recursive: true, force: true });
			rmSync(outside, { recursive: true, force: true });
		}
	});
});
