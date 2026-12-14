import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearContinuation, loadContinuation, saveContinuation } from "./persistence.ts";

const roots: string[] = [];
const cwd = "/project/gen020";
const record = { iterations: 13, pid: process.pid };
function home(): string {
	const root = mkdtempSync(join(tmpdir(), "gen020-cont-"));
	roots.push(root);
	return root;
}
function stateDir(root: string, name = ".svelka"): string {
	return join(root, name, "projects", createHash("sha256").update(cwd).digest("base64url").slice(0, 32));
}
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("exact .svelka -> .nakata sibling alias saves, loads and clears canonically", () => {
	const root = home();
	mkdirSync(join(root, ".nakata"));
	symlinkSync(".nakata", join(root, ".svelka"));
	saveContinuation(cwd, record, root);
	expect(loadContinuation(cwd, root)).toEqual(record);
	expect(existsSync(join(stateDir(root, ".nakata"), "continuation.json"))).toBe(true);
	clearContinuation(cwd, root);
	expect(loadContinuation(cwd, root)).toBeNull();
});
test("default home uses profile runtime home and not OS homedir", () => {
	const root = home();
	const old = process.env.NAKATA_RUNTIME_HOME;
	process.env.NAKATA_RUNTIME_HOME = root;
	try {
		saveContinuation(cwd, record);
		expect(loadContinuation(cwd)).toEqual(record);
		clearContinuation(cwd);
		expect(loadContinuation(cwd)).toBeNull();
	} finally {
		if (old === undefined) delete process.env.NAKATA_RUNTIME_HOME;
		else process.env.NAKATA_RUNTIME_HOME = old;
	}
});
test("foreign and dangling legacy aliases never create state in their target", () => {
	for (const dangling of [false, true]) {
		const root = home();
		const outside = join(root, "elsewhere");
		if (!dangling) mkdirSync(outside);
		symlinkSync("elsewhere", join(root, ".svelka"));
		saveContinuation(cwd, record, root);
		clearContinuation(cwd, root);
		expect(loadContinuation(cwd, root)).toBeNull();
		expect(existsSync(join(outside, "projects"))).toBe(false);
	}
});
test("symlinked projects and project-key directories fail closed", () => {
	for (const which of ["projects", "key"]) {
		const root = home();
		const redirected = join(root, "redirected");
		mkdirSync(redirected);
		const projects = join(root, ".svelka", "projects");
		mkdirSync(join(root, ".svelka"));
		if (which === "projects") symlinkSync(redirected, projects);
		else {
			mkdirSync(projects);
			symlinkSync(redirected, stateDir(root));
		}
		const sentinel = join(redirected, "safe");
		writeFileSync(sentinel, "untouched");
		saveContinuation(cwd, record, root);
		clearContinuation(cwd, root);
		expect(loadContinuation(cwd, root)).toBeNull();
		expect(readFileSync(sentinel, "utf8")).toBe("untouched");
	}
});
test("a non-regular FIFO never blocks load", () => {
	const root = home();
	const dir = stateDir(root);
	mkdirSync(dir, { recursive: true });
	const leaf = join(dir, "continuation.json");
	const mkfifo = Bun.spawnSync(["mkfifo", leaf]);
	expect(mkfifo.exitCode).toBe(0);
	expect(loadContinuation(cwd, root)).toBeNull();
});
test("oversized continuation rejects without reading the tail", () => {
	const root = home();
	const dir = stateDir(root);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "continuation.json"), "x".repeat(16 * 1024 + 1));
	expect(loadContinuation(cwd, root)).toBeNull();
});
test("clear will not remove a directory masquerading as a continuation leaf", () => {
	const root = home();
	const leaf = join(stateDir(root), "continuation.json");
	mkdirSync(leaf, { recursive: true });
	clearContinuation(cwd, root);
	expect(lstatSync(leaf).isDirectory()).toBe(true);
});
test("clear removes a leaf symlink, not the outside target", () => {
	const root = home();
	const dir = stateDir(root);
	mkdirSync(dir, { recursive: true });
	const target = join(root, "outside");
	writeFileSync(target, "safe");
	const leaf = join(dir, "continuation.json");
	symlinkSync(target, leaf);
	clearContinuation(cwd, root);
	expect(readFileSync(target, "utf8")).toBe("safe");
	expect(existsSync(leaf)).toBe(false);
});
