// Smoke test for the skill subsystem (no provider / no network):
// frontmatter parser, loader (discovery + precedence + fallbacks), registry
// (lazy body load), and the Skill tool's input handling.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildSkillRegistry,
	loadSkills,
	parseFrontmatter,
	SkillRegistry,
} from "../src/skills/index.ts";
import type { SkillMeta } from "../src/skills/types.ts";
import { skillTool } from "../src/tools/skill.ts";
import type { ToolContext } from "../src/tools/types.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

/** Write a SKILL.md under <root>/.svelka/skills/<dir>/SKILL.md. */
function writeProjectSkill(root: string, dir: string, contents: string): void {
	const d = join(root, ".svelka", "skills", dir);
	mkdirSync(d, { recursive: true });
	writeFileSync(join(d, "SKILL.md"), contents, "utf8");
}

async function main(): Promise<void> {
	// ── 1. parseFrontmatter ─────────────────────────────────────────────────────
	console.error("[1] parseFrontmatter");
	{
		const { fields, body } = parseFrontmatter(
			"---\nname: foo\ndescription: bar baz\n---\n# Body\nhello",
		);
		check("name parsed", fields.name === "foo");
		check("description parsed", fields.description === "bar baz");
		check("body parsed", body.trim() === "# Body\nhello");
	}
	check(
		"no frontmatter → empty fields, whole text is body",
		(() => {
			const { fields, body } = parseFrontmatter("# Just a body\ntext");
			return Object.keys(fields).length === 0 && body === "# Just a body\ntext";
		})(),
	);
	check(
		"quoted values are unquoted",
		(() => {
			const { fields } = parseFrontmatter(
				'---\nname: "q-name"\ndescription: \'q-desc\'\n---\nx',
			);
			return fields.name === "q-name" && fields.description === "q-desc";
		})(),
	);
	check(
		"comment + blank lines in frontmatter ignored",
		(() => {
			const { fields } = parseFrontmatter(
				"---\n# a comment\n\nname: n\n---\nx",
			);
			return fields.name === "n" && fields["# a comment"] === undefined;
		})(),
	);
	check(
		"fence with trailing whitespace still parses",
		(() => {
			const { fields } = parseFrontmatter("--- \nname: ok\n--- \nbody");
			return fields.name === "ok";
		})(),
	);

	// ── 2. loader: discovery + fallbacks + skipping ─────────────────────────────
	console.error("[2] loadSkills discovery");
	const tmp = mkdtempSync(join(tmpdir(), "svelka-skills-"));
	try {
		writeProjectSkill(
			tmp,
			"alpha",
			"---\nname: alpha\ndescription: Alpha skill\n---\nDo alpha.",
		);
		// Frontmatter present but no name → falls back to the directory name.
		writeProjectSkill(tmp, "no-name", "---\ndescription: has no name\n---\nbody");
		// A directory with no SKILL.md → skipped.
		mkdirSync(join(tmp, ".svelka", "skills", "empty-dir"), { recursive: true });
		// A loose (non-directory) file in the skills root → skipped.
		writeFileSync(join(tmp, ".svelka", "skills", "loose.txt"), "x", "utf8");

		const metas = loadSkills(tmp);
		const byName = new Map(metas.map((m) => [m.name, m] as const));
		check("alpha discovered (project source)", byName.get("alpha")?.source === "project");
		check("alpha description correct", byName.get("alpha")?.description === "Alpha skill");
		check("missing name falls back to dir name", byName.has("no-name"));
		check("dir without SKILL.md skipped", !byName.has("empty-dir"));
		check("loose non-dir file skipped", !byName.has("loose.txt"));
		// Built-in skill always present alongside project skills.
		check("builtin conventional-commit present", byName.has("conventional-commit"));
		check(
			"builtin source is 'builtin'",
			byName.get("conventional-commit")?.source === "builtin",
		);

		// ── 3. precedence: project overrides builtin on name collision ──────────────
		console.error("[3] precedence (project > user > builtin)");
		writeProjectSkill(
			tmp,
			"conventional-commit",
			"---\nname: conventional-commit\ndescription: PROJECT OVERRIDE\n---\noverridden body",
		);
		const metas2 = loadSkills(tmp);
		const cc = metas2.find((m) => m.name === "conventional-commit");
		check("collision resolves to project source", cc?.source === "project");
		check("collision uses project description", cc?.description === "PROJECT OVERRIDE");
		check("collision path under tmp project dir", !!cc && cc.path.startsWith(tmp));

		// ── 4. SkillRegistry: lazy body load ────────────────────────────────────────
		console.error("[4] SkillRegistry");
		const reg = buildSkillRegistry(tmp);
		check("registry has alpha", reg.has("alpha"));
		check("registry get returns meta", reg.get("alpha")?.name === "alpha");
		check("unknown get → undefined", reg.get("nope") === undefined);
		check("infos lists name+description", reg.infos().some((i) => i.name === "alpha"));
		const loaded = reg.load("alpha");
		check("load returns body", loaded?.body === "Do alpha.");
		check("load unknown → undefined", reg.load("nope") === undefined);
		// Overridden skill loads the project body, not the builtin one.
		check(
			"load honors precedence body",
			reg.load("conventional-commit")?.body === "overridden body",
		);

		// register() overrides (does not throw) on duplicate name.
		const r2 = new SkillRegistry();
		const m1: SkillMeta = { name: "x", description: "one", path: "/a", source: "user" };
		const m2: SkillMeta = { name: "x", description: "two", path: "/b", source: "project" };
		r2.register(m1);
		r2.register(m2);
		check("register overrides on dup (no throw)", r2.get("x")?.description === "two");

		// ── 5. Skill tool input handling ────────────────────────────────────────────
		console.error("[5] Skill tool");
		const baseCtx = { cwd: tmp } as unknown as ToolContext;
		check(
			"no skill name → isError",
			(await skillTool.execute({ skill: "" }, baseCtx)).isError === true,
		);
		check(
			"no loadSkill wired → isError",
			(await skillTool.execute({ skill: "alpha" }, baseCtx)).isError === true,
		);
		// Wire a registry-backed loadSkill (mirrors headless) and exercise it.
		const ctx: ToolContext = {
			...baseCtx,
			loadSkill: async (name, args) => {
				const s = reg.load(name);
				if (!s) {
					return {
						content: `Skill '${name}' not found. Available skills: ${reg
							.all()
							.map((x) => x.name)
							.join(", ")}.`,
						isError: true,
					};
				}
				return { content: `# Skill: ${s.meta.name}\n\n${s.body}${args ? `\n\nArguments: ${args}` : ""}` };
			},
		};
		const ok = await skillTool.execute({ skill: "alpha" }, ctx);
		check("known skill returns body, no error", !ok.isError && ok.content.includes("Do alpha."));
		const withArgs = await skillTool.execute({ skill: "alpha", args: "X Y" }, ctx);
		check("args are appended", withArgs.content.includes("Arguments: X Y"));
		const unknown = await skillTool.execute({ skill: "ghost" }, ctx);
		check("unknown skill → isError + lists available", unknown.isError === true && unknown.content.includes("alpha"));
		check("Skill tool is read-only", skillTool.readOnly === true);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}

	console.error(`\nsmoke-skills: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
	console.error("smoke-skills crashed:", e);
	process.exit(1);
});
