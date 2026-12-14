#!/usr/bin/env bun
// Smoke test for src/skills/loader.ts: SKILL.md discovery + the dependency-free
// frontmatter parser. 0 coverage before this. parseFrontmatter is pure; skillRoots
// is pure given cwd; loadSkills is driven through a temp project root (the user root
// uses the real homedir, which Bun's os.homedir() will not let a test relocate, so
// only project-scope discovery + precedence are asserted, read-only against real
// builtin/user roots). Pins: flat key:value parsing with one-layer quote stripping,
// colon-in-value split on the FIRST colon, comment/blank/colonless lines skipped, no
// fence → whole text is body; name falls back to the dir, description to a stub;
// precedence is project > user > builtin (later root wins a name collision).

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { loadSkills, parseFrontmatter, skillRoots } from "../src/skills/loader.ts";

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

function main(): void {
	// ── parseFrontmatter: no fence → empty fields, whole text is body ────────────
	{
		const r = parseFrontmatter("just a body, no frontmatter\nsecond line");
		check("no fence yields empty fields", Object.keys(r.fields).length === 0);
		check("no fence keeps the whole text as body", r.body === "just a body, no frontmatter\nsecond line");
	}

	// ── parseFrontmatter: basic key/value + body ─────────────────────────────────
	{
		const r = parseFrontmatter("---\nname: foo\ndescription: a helpful skill\n---\nthe body here");
		check("parses name", r.fields.name === "foo");
		check("parses description", r.fields.description === "a helpful skill");
		check("extracts the body after the closing fence", r.body === "the body here");
	}

	// ── parseFrontmatter: one layer of matching quotes is stripped ───────────────
	{
		const dq = parseFrontmatter('---\nname: "quoted"\n---\n');
		check("strips matching double quotes", dq.fields.name === "quoted");
		const sq = parseFrontmatter("---\nname: 'quoted'\n---\n");
		check("strips matching single quotes", sq.fields.name === "quoted");
		const mismatch = parseFrontmatter("---\nname: \"oops'\n---\n");
		check("does not strip mismatched quotes", mismatch.fields.name === "\"oops'");
		// A lone quote char is length 1, so the `val.length >= 2` guard is false and it
		// is kept verbatim (slicing a 1-char string would otherwise drop it to ""). The
		// mismatched case above is length >= 2; this exercises the short-value guard.
		const lone = parseFrontmatter('---\nname: "\n---\n');
		check("a lone quote char (length < 2) is kept, not stripped", lone.fields.name === '"');
	}

	// ── parseFrontmatter: a line with an empty key (leading colon) is skipped ─────
	{
		// "key" is "" after the colon split, so the `if (key)` guard drops it: a stray
		// ": value" line in malformed frontmatter must not create an empty-named field,
		// and the real field on the next line must still survive. Distinct from the
		// colonless-line skip (idx === -1); here idx === 0.
		const r = parseFrontmatter("---\n: orphan value\nname: real\n---\n");
		check("an empty-key line (leading colon) is skipped", !("" in r.fields));
		check("a real field after an empty-key line still parses", r.fields.name === "real" && Object.keys(r.fields).length === 1);
	}

	// ── parseFrontmatter: value containing a colon splits on the FIRST colon ─────
	{
		const r = parseFrontmatter("---\ndescription: see http://example.com/x\n---\n");
		check("a colon inside the value is preserved (split on first colon)", r.fields.description === "see http://example.com/x");
	}

	// ── parseFrontmatter: comment / blank / colonless lines are ignored ──────────
	{
		const r = parseFrontmatter("---\n# a comment\n\nname: keep\nnocolonhere\n---\n");
		check("comment lines are skipped", !("# a comment" in r.fields));
		check("the real field survives among noise", r.fields.name === "keep");
		check("a line without a colon is skipped", Object.keys(r.fields).length === 1);
	}

	// ── parseFrontmatter: CRLF + trailing whitespace on the fence line ───────────
	{
		const r = parseFrontmatter("---  \r\nname: crlf\r\n---  \r\nbody");
		check("handles CRLF and trailing fence whitespace", r.fields.name === "crlf" && r.body === "body");
	}

	// ── skillRoots: legacy + primary roots, lowest-precedence first ───────────────
	{
		// skillRoots derives the user root from runtimeHome(); pin it to the
		// real homedir so an inherited NAKATA_RUNTIME_HOME (operator shell)
		// cannot redirect the canonical path this assertion pins.
		const savedRuntimeHome = process.env.NAKATA_RUNTIME_HOME;
		delete process.env.NAKATA_RUNTIME_HOME;
		delete process.env.SVELKA_RUNTIME_HOME;
		const cwd = "/some/work/dir";
		const roots = skillRoots(cwd);
		check("skillRoots returns builtin + legacy/primary user/project roots", roots.length === 5);
		check("root order keeps canonical roots after their legacy fallback", roots.map((r) => r.source).join(",") === "builtin,user,user,project,project");
		check("canonical user root is under ~/.nakata", roots[2].root === join(homedir(), ".nakata", "skills"));
		check("canonical project root is under cwd/.nakata", roots[4].root === join(cwd, ".nakata", "skills"));
		if (savedRuntimeHome === undefined) delete process.env.NAKATA_RUNTIME_HOME;
		else process.env.NAKATA_RUNTIME_HOME = savedRuntimeHome;
	}

	// ── loadSkills: project-scope discovery, fallbacks, precedence ───────────────
	{
		const cwd = mkdtempSync(join(tmpdir(), "svk-skills-"));
		const skillsDir = join(cwd, ".svelka", "skills");
		// A normal project skill.
		mkdirSync(join(skillsDir, "zzz-smoke-skill"), { recursive: true });
		writeFileSync(join(skillsDir, "zzz-smoke-skill", "SKILL.md"), "---\nname: zzz-smoke-skill\ndescription: a project test skill\n---\nbody");
		// A skill with NO frontmatter → name from dir, description stub.
		mkdirSync(join(skillsDir, "no-meta-skill"), { recursive: true });
		writeFileSync(join(skillsDir, "no-meta-skill", "SKILL.md"), "just instructions, no frontmatter");
		// A name that collides with the builtin `conventional-commit` → project wins.
		mkdirSync(join(skillsDir, "cc-override"), { recursive: true });
		writeFileSync(join(skillsDir, "cc-override", "SKILL.md"), "---\nname: conventional-commit\ndescription: overridden\n---\n");

		const skills = loadSkills(cwd);
		const zzz = skills.find((s) => s.name === "zzz-smoke-skill");
		check("a project skill is discovered", zzz !== undefined);
		check("a project skill has source 'project'", zzz?.source === "project");
		check("a project skill keeps its frontmatter description", zzz?.description === "a project test skill");
		check("a project skill records the SKILL.md path", typeof zzz?.path === "string" && zzz!.path.endsWith("SKILL.md"));

		const noMeta = skills.find((s) => s.name === "no-meta-skill");
		check("a frontmatter-less skill falls back to the directory name", noMeta !== undefined);
		check("a frontmatter-less skill gets the stub description", noMeta?.description === "(no description)");

		const cc = skills.find((s) => s.name === "conventional-commit");
		check("project overrides the builtin on a name collision", cc?.source === "project" && cc?.description === "overridden");

		// Map-dedup invariant: names are unique in the result.
		const names = skills.map((s) => s.name);
		check("loaded skill names are unique (collision deduped)", names.length === new Set(names).size);
	}

	// ── builtin delivery workflow: automatic but selectively triggered ─────────
	{
		const cwd = mkdtempSync(join(tmpdir(), "svk-delivery-skill-"));
		const skill = loadSkills(cwd).find((s) => s.name === "delivery-workflow");
		check("delivery-workflow is discovered as a builtin", skill?.source === "builtin");
		check(
			"delivery-workflow targets substantial coding work",
			skill?.description.includes("complex") === true &&
				skill.description.includes("behavior-changing") === true,
		);
		check(
			"delivery-workflow excludes simple and read-only tasks",
			skill?.description.includes("Do not use") === true &&
				skill.description.includes("read-only") === true,
		);
	}

	console.error(`\nsmoke-skill-loader: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
