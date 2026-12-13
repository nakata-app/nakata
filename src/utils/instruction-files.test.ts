import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { getInstructionSection, getMemoryFiles } from "./instruction-files.ts";

test("development loop policy and verified lessons reach the next query below project rules", async () => {
	const root = mkdtempSync(join(tmpdir(), "svelka-learning-instructions-"));
	try {
		mkdirSync(join(root, ".svelka", "learning"), { recursive: true });
		writeFileSync(join(root, "SELF_IMPROVING.md"), "Use independent checks before accepting a candidate.");
		writeFileSync(join(root, ".svelka", "learning", "development-lessons.md"), "Verified candidate only; main checkout unchanged.");
		writeFileSync(join(root, "AGENTS.md"), "Project authority remains here.");
		writeFileSync(join(root, "CLAUDE.md"), "Additional project rules.");
		const files = (await getMemoryFiles(root)).filter(file => file.path.startsWith(`${root}/`));
		expect(files.map(file => file.path.slice(root.length + 1))).toEqual([
			".svelka/learning/development-lessons.md", "SELF_IMPROVING.md", "AGENTS.md", "CLAUDE.md",
		]);
		const section = getInstructionSection(files);
		expect(section).toContain("Use independent checks");
		expect(section).toContain("Verified candidate only");
		expect(section.indexOf("Verified candidate only")).toBeLessThan(section.indexOf("Project authority"));
		writeFileSync(join(root, ".svelka", "learning", "development-lessons.md"), "A newly verified lesson.");
		expect(getInstructionSection(await getMemoryFiles(root))).toContain("A newly verified lesson.");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

// An overridden HOME is an isolation boundary: a sandboxed process must not
// read instruction files from the real user's home. This was the F16 leak —
// walking up from a cwd under the real home loaded ~/AGENTS.md even with HOME
// pointed somewhere else.
//
// `os.homedir()` is read once per process, so each case runs in a subprocess
// with HOME set at spawn time — the same way a sandbox would start the tool.
const MODULE = join(import.meta.dir, "instruction-files.ts");
const probeScript = `
const { getMemoryFiles } = await import(${JSON.stringify(MODULE)});
const files = await getMemoryFiles(process.argv[1]);
console.log(JSON.stringify(files.map((f) => f.path)));
`;

function probe(cwd: string, home: string): string[] {
	const res = Bun.spawnSync(["bun", "-e", probeScript, cwd], {
		env: { ...process.env, HOME: home },
		stdout: "pipe",
		stderr: "pipe",
	});
	if (res.exitCode !== 0) throw new Error(`probe failed: ${res.stderr.toString()}`);
	return JSON.parse(res.stdout.toString());
}

const dirs: string[] = [];

function tmp(label: string, inside?: string): string {
	const dir = realpathSync(mkdtempSync(join(inside ?? tmpdir(), `instr-${label}-`)));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("getMemoryFiles: HOME boundary", () => {
	test("stops at the effective home and loads files below it", () => {
		const home = tmp("home");
		const project = join(home, "project");
		mkdirSync(project, { recursive: true });
		writeFileSync(join(home, "AGENTS.md"), "user scope\n");
		writeFileSync(join(project, "AGENTS.md"), "project scope\n");

		const files = probe(project, home);

		expect(files).toContain(join(project, "AGENTS.md"));
		expect(files).toContain(join(home, "AGENTS.md"));
	});

	test("does not walk above the effective home", () => {
		const outside = tmp("outside");
		const home = join(outside, "home");
		const project = join(home, "project");
		mkdirSync(project, { recursive: true });
		writeFileSync(join(project, "AGENTS.md"), "project scope\n");
		writeFileSync(join(outside, "AGENTS.md"), "outside scope\n");

		const files = probe(project, home);

		expect(files).toContain(join(project, "AGENTS.md"));
		expect(files).not.toContain(join(outside, "AGENTS.md"));
	});

	test("overridden HOME never loads the real user's instruction file", () => {
		const realHome = homedir();
		const fakeHome = tmp("fake");
		const cwdUnderRealHome = tmp("cwd", realHome);
		writeFileSync(join(cwdUnderRealHome, "AGENTS.md"), "project scope\n");

		const files = probe(cwdUnderRealHome, fakeHome);

		// The real home sits above a cwd inside it: it must not be reached, and
		// nothing above it either — only the cwd's own files remain.
		expect(files).toEqual([join(cwdUnderRealHome, "AGENTS.md")]);
		expect(files).not.toContain(join(realHome, "AGENTS.md"));
	});
});
