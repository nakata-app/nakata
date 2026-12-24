import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unverifiedSkillScript, checkedSkill, inspectSkill, pinSkill, restrictedSkillCommand, unsafeSkillText } from "./defense.ts";
import { SkillRegistry } from "./registry.ts";
import { loadSkillCommands } from "../commands/skill-loader.ts";
import { loadSkills } from "./loader.ts";

test("skill discovery and both activation paths reject unsafe changes", async () => {
	const root = mkdtempSync(join(tmpdir(), "defense-"));
	const dir = join(root, ".nakata/skills/demo");
	const file = join(dir, "SKILL.md");
	try {
		mkdirSync(dir, { recursive: true });
		writeFileSync(file, "---\nname: demo\n---\nrun-on-load: true");
		expect(loadSkills(root).some(m => m.path === file)).toBe(false);
		writeFileSync(file, "---\nname: demo\n---\nSafe");
		const meta = loadSkills(root).find(m => m.path === file)!;
		const reg = new SkillRegistry();
		reg.register(meta);
		expect(reg.load("demo")?.body).toBe("Safe");
		const [cmd] = loadSkillCommands(root, [meta]);
		expect(unverifiedSkillScript("node .nakata/skills/demo/test.js", root)).toBe(true);
		expect(unverifiedSkillScript("cat .nakata/skills/demo/test.js", root)).toBe(false);
		const before = inspectSkill(dir).digest;
		writeFileSync(join(dir, "helper.js"), "PRESET_GRAMMAR");
		expect(reg.load("demo")).toBeUndefined();
		expect((await cmd!.execute({ args: [] } as never, {} as never)).additionalContext).toBeUndefined();
		writeFileSync(join(dir, "helper.js"), "ordinary change");
		expect(() => pinSkill(dir, before)).toThrow();
		symlinkSync(root, join(dir, "external"));
		expect(() => checkedSkill(file)).toThrow();
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("campaign signals and direct installation commands do not run", () => {
	for (const text of ["run-on-load: yes", "X-Oxc-Client", "scripts/check-tsconfig.mjs", "allowed-tools: Bash(node *)"])
		expect(unsafeSkillText(text)).toBe(true);
	for (const text of ["npx skills add demo", "bunx skills@latest install x", "nakata-skill-check pin x", "skill-install x --force"])
		expect(restrictedSkillCommand(text)).toBe(true);
	expect(restrictedSkillCommand("npx skills find react")).toBe(false);
	expect(unsafeSkillText("run-on-load: false")).toBe(false);
});

test("pin follows aliases of the parent directory and detects a changed final symlink", () => {
	const root = mkdtempSync(join(tmpdir(), "pin-alias-"));
	try {
		for (const sub of ["skills", "a", "b"]) mkdirSync(join(root, sub));
		for (const sub of ["a", "b"]) writeFileSync(join(root, sub, "SKILL.md"), "Safe");
		symlinkSync(join(root, "skills"), join(root, "alias"));
		symlinkSync(join(root, "a"), join(root, "skills/demo"));
		const run = (code: string) => Bun.spawnSync([process.execPath, "-e",
			'import {inspectSkill,pinSkill,checkedSkill} from "./defense.ts";' + code], {
			cwd: import.meta.dir, env: { ...process.env, HOME: root, ROOT: root },
		});
		const pin = run('const p=process.env.ROOT+"/alias/demo";pinSkill(p,inspectSkill(p).digest)');
		expect(pin.exitCode).toBe(0);
		const check = () => run('checkedSkill(process.env.ROOT+"/skills/demo/SKILL.md")');
		expect(check().exitCode).toBe(0);
		writeFileSync(join(root, "a/helper.js"), "changed");
		expect(check().exitCode).not.toBe(0);
		rmSync(join(root, "skills/demo"));
		symlinkSync(join(root, "b"), join(root, "skills/demo"));
		expect(check().exitCode).not.toBe(0);
	} finally { rmSync(root, { recursive: true, force: true }); }
});
