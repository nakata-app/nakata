#!/usr/bin/env bun
// Smoke test for src/skills/registry.ts: SkillRegistry, the in-memory map of
// skill metadata plus a lazy disk-backed load(). The map ops are pure; load()
// reads a real file, so the test writes one in a temp dir. 0 coverage before
// this. Every pinned value was captured with a bun probe first, then frozen.
// Pins: register/get/has/all/infos round-trip; register OVERRIDES on a name
// collision (last wins, no throw, map size unchanged, original slot kept); all()
// preserves insertion order; infos() projects to name+description only; load()
// strips frontmatter and trims the body; load() of an unknown name OR an
// unreadable/removed file returns undefined (TOCTOU-safe, never throws).

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SkillRegistry } from "../src/skills/registry.ts";
import type { SkillMeta } from "../src/skills/types.ts";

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
const eq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

function meta(name: string, description: string, path = "/nonexistent"): SkillMeta {
	return { name, description, path, source: "user" };
}

function main(): void {
	// ── empty registry ───────────────────────────────────────────────────────
	{
		const r = new SkillRegistry();
		check("empty: get -> undefined", r.get("x") === undefined);
		check("empty: has -> false", r.has("x") === false);
		check("empty: all -> []", eq(r.all(), []));
		check("empty: infos -> []", eq(r.infos(), []));
	}

	// ── register / get / has / all / infos round-trip ────────────────────────
	{
		const r = new SkillRegistry();
		const m = meta("alpha", "first skill");
		r.register(m);
		check("get returns the registered meta", eq(r.get("alpha"), m));
		check("has is true for a registered name", r.has("alpha") === true);
		check("has is false for an unregistered name", r.has("beta") === false);
		check("all contains the registered meta", eq(r.all(), [m]));
		check("infos projects to name+description only (no path/source)", eq(r.infos(), [{ name: "alpha", description: "first skill" }]));
	}

	// ── insertion order + override on name collision ─────────────────────────
	{
		const r = new SkillRegistry();
		r.register(meta("a", "A"));
		r.register(meta("b", "B"));
		r.register(meta("c", "C"));
		check("all preserves insertion order", eq(r.all().map((s) => s.name), ["a", "b", "c"]));
		// re-register 'b' with a new description: last wins, no throw
		r.register(meta("b", "B2"));
		check("re-registering a name overrides (last wins)", r.get("b")?.description === "B2");
		check("override does not grow the map", r.all().length === 3);
		check("override keeps the original insertion slot", eq(r.all().map((s) => s.name), ["a", "b", "c"]));
	}

	// ── load(): reads + frontmatter-strips + trims the body ──────────────────
	{
		const dir = mkdtempSync(join(tmpdir(), "skreg-"));
		const path = join(dir, "skill.md");
		writeFileSync(path, "---\nname: doc\ndescription: d\n---\n\n  Body line.  \n");
		const r = new SkillRegistry();
		const m = meta("doc", "d", path);
		r.register(m);
		const loaded = r.load("doc");
		check("load returns the body with frontmatter stripped + trimmed", loaded?.body === "Body line.");
		check("load returns the same meta object", loaded?.meta === m);
	}

	// ── load(): unknown name and unreadable file both -> undefined ───────────
	{
		const r = new SkillRegistry();
		check("load of an unknown name returns undefined", r.load("ghost") === undefined);
		r.register(meta("missing", "m", "/no/such/file/at/all.md"));
		check("load of a removed/unreadable file returns undefined (no throw)", r.load("missing") === undefined);
	}

	// ── load(): compiled-in builtin body does not require a disk file ────────
	{
		const r = new SkillRegistry();
		r.register({
			...meta("embedded", "built in", "builtin:embedded/SKILL.md"),
			embeddedBody: "  Embedded instructions.  ",
		});
		check(
			"load returns an embedded builtin body without reading disk",
			r.load("embedded")?.body === "Embedded instructions.",
		);
	}

	console.error(`\nsmoke-skills-registry: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
