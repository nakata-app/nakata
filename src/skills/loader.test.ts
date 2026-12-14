import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSkills, parseFrontmatter } from "./loader.ts";

describe("skills loader deduplication and head-read", () => {
	test("deduplicates symlinked .svelka/.nakata roots while preserving highest precedence", () => {
		const root = mkdtempSync(join(tmpdir(), "nakata-skills-loader-"));
		const prevHome = process.env.SVELKA_RUNTIME_HOME;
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
			process.env.SVELKA_RUNTIME_HOME = root;
			const skills = loadSkills(root);
			const demo = skills.find((s) => s.name === "demo-skill");
			expect(demo).toBeDefined();
			expect(demo?.description).toBe("Fast head-read test");
			expect(demo?.source).toBe("project");
			expect(demo?.path).toBe(join(root, ".nakata", "skills", "demo-skill", "SKILL.md"));
		} finally {
			if (prevHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
			else process.env.SVELKA_RUNTIME_HOME = prevHome;
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("falls back to full file read when frontmatter exceeds 4KB head buffer", () => {
		const root = mkdtempSync(join(tmpdir(), "nakata-skills-large-fm-"));
		const prevHome = process.env.SVELKA_RUNTIME_HOME;
		try {
			const skillDir = join(root, ".nakata", "skills", "big-fm");
			mkdirSync(skillDir, { recursive: true });
			const padding = `# ${"x".repeat(5000)}\n`;
			const content = `---\n${padding}name: big-fm\ndescription: Past 4KB frontmatter\n---\n\nBody text\n`;
			writeFileSync(join(skillDir, "SKILL.md"), content, "utf8");
			process.env.SVELKA_RUNTIME_HOME = root;
			const skills = loadSkills(root);
			const found = skills.find((s) => s.name === "big-fm");
			expect(found?.description).toBe("Past 4KB frontmatter");
			expect(parseFrontmatter(content).body.trim()).toBe("Body text");
		} finally {
			if (prevHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
			else process.env.SVELKA_RUNTIME_HOME = prevHome;
			rmSync(root, { recursive: true, force: true });
		}
	});
});
