import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearContinuation, loadContinuation, saveContinuation } from "./persistence.ts";

const roots: string[] = [];
const CWD = "/audit/project";
function tempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "svelka-cont-hardening-"));
	roots.push(root);
	return root;
}
function recordDir(home: string): string {
	const key = createHash("sha256").update(CWD).digest("base64url").slice(0, 32);
	return join(home, ".svelka", "projects", key);
}

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("continuation save replaces a symlink leaf without truncating its target", () => {
	const home = tempRoot();
	const dir = recordDir(home);
	mkdirSync(dir, { recursive: true });
	const target = join(home, "unrelated.json");
	writeFileSync(target, "do-not-touch", "utf8");
	const leaf = join(dir, "continuation.json");
	symlinkSync(target, leaf);

	saveContinuation(CWD, { iterations: 4, pid: process.pid }, home);

	expect(readFileSync(target, "utf8")).toBe("do-not-touch");
	expect(lstatSync(leaf).isSymbolicLink()).toBe(false);
	expect(loadContinuation(CWD, home)).toEqual({ iterations: 4, pid: process.pid });
});

test("continuation read refuses a symlink leaf", () => {
	const home = tempRoot();
	const dir = recordDir(home);
	mkdirSync(dir, { recursive: true });
	const target = join(home, "forged.json");
	writeFileSync(target, JSON.stringify({ iterations: 199, pid: process.pid }), "utf8");
	symlinkSync(target, join(dir, "continuation.json"));

	expect(loadContinuation(CWD, home)).toBeNull();
});

test("continuation IO refuses a symlinked project-state directory", () => {
	const home = tempRoot();
	const redirected = join(home, "redirected");
	mkdirSync(redirected);
	mkdirSync(join(home, ".svelka"));
	symlinkSync(redirected, join(home, ".svelka", "projects"));
	const sentinel = join(redirected, "sentinel");
	writeFileSync(sentinel, "safe", "utf8");

	saveContinuation(CWD, { iterations: 1, pid: process.pid }, home);
	clearContinuation(CWD, home);

	expect(loadContinuation(CWD, home)).toBeNull();
	expect(readFileSync(sentinel, "utf8")).toBe("safe");
});

test("malformed loop policy fails closed instead of resetting the safety counter", () => {
	const home = tempRoot();
	const dir = recordDir(home);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "continuation.json"), JSON.stringify({ iterations: -100, pid: process.pid }), "utf8");
	expect(loadContinuation(CWD, home)).toBeNull();
});
