import { afterEach, expect, test } from "bun:test";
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
import { clearHeartbeat, readHeartbeat, writeHeartbeat } from "./watchdog-heartbeat.ts";

const roots: string[] = [];
function tempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "svelka-heartbeat-"));
	roots.push(root);
	return root;
}

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("heartbeat write does not follow the old predictable temp symlink", () => {
	const root = tempRoot();
	const dir = join(root, ".svelka");
	mkdirSync(dir);
	const target = join(root, "unrelated.txt");
	writeFileSync(target, "do-not-touch", "utf8");
	symlinkSync(target, join(dir, `autonomous-watchdog.json.tmp.${process.pid}`));

	writeHeartbeat(process.pid, "/project", 123, root);

	expect(readFileSync(target, "utf8")).toBe("do-not-touch");
	expect(readHeartbeat(root)).toEqual({ pid: process.pid, ts: 123, cwd: "/project" });
});

test("heartbeat read refuses a symlink leaf and write repairs it atomically", () => {
	const root = tempRoot();
	const dir = join(root, ".svelka");
	mkdirSync(dir);
	const target = join(root, "forged.json");
	writeFileSync(target, JSON.stringify({ pid: process.pid, ts: 999, cwd: "/forged" }), "utf8");
	const leaf = join(dir, "autonomous-watchdog.json");
	symlinkSync(target, leaf);

	expect(readHeartbeat(root)).toBeNull();
	writeHeartbeat(process.pid, "/real", 456, root);

	expect(readFileSync(target, "utf8")).toContain("/forged");
	expect(lstatSync(leaf).isSymbolicLink()).toBe(false);
	expect(readHeartbeat(root)).toEqual({ pid: process.pid, ts: 456, cwd: "/real" });
});

test("heartbeat operations refuse a symlinked state directory", () => {
	const root = tempRoot();
	const redirected = join(root, "redirected");
	mkdirSync(redirected);
	const heartbeat = join(redirected, "autonomous-watchdog.json");
	writeFileSync(heartbeat, "sentinel", "utf8");
	symlinkSync(redirected, join(root, ".svelka"));

	writeHeartbeat(process.pid, "/project", 123, root);
	clearHeartbeat(root);

	expect(readHeartbeat(root)).toBeNull();
	expect(readFileSync(heartbeat, "utf8")).toBe("sentinel");
});

test("heartbeat reader rejects malformed ownership records", () => {
	const root = tempRoot();
	const dir = join(root, ".svelka");
	mkdirSync(dir);
	writeFileSync(join(dir, "autonomous-watchdog.json"), JSON.stringify({ pid: -1, ts: 1, cwd: "/x" }), "utf8");
	expect(readHeartbeat(root)).toBeNull();
});
