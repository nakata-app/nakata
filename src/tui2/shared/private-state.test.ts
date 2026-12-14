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
import { privateMtimeMs, readPrivateUtf8, writePrivateUtf8 } from "./private-state.ts";

const roots: string[] = [];
const makeRoot = (): string => {
	const root = mkdtempSync(join(tmpdir(), "svelka-private-state-"));
	roots.push(root);
	return root;
};

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("private-state reads refuse a symlink leaf", () => {
	const root = makeRoot();
	const dir = join(root, ".svelka", "cache");
	mkdirSync(dir, { recursive: true });
	const target = join(root, "secret.json");
	writeFileSync(target, '[{"text":"secret"}]', "utf8");
	symlinkSync(target, join(dir, "session-memory.json"));

	expect(readPrivateUtf8(root, [".svelka", "cache"], "session-memory.json")).toBeNull();
	expect(privateMtimeMs(root, [".svelka", "cache"], "session-memory.json")).toBeNull();
});

test("private-state writes replace a symlink leaf without touching its target", () => {
	const root = makeRoot();
	const dir = join(root, ".svelka", "cache");
	mkdirSync(dir, { recursive: true });
	const target = join(root, "unrelated.json");
	writeFileSync(target, "do-not-touch", "utf8");
	const leaf = join(dir, "session-memory.json");
	symlinkSync(target, leaf);

	expect(writePrivateUtf8(root, [".svelka", "cache"], "session-memory.json", "[]")).toBe(true);
	expect(readFileSync(target, "utf8")).toBe("do-not-touch");
	expect(lstatSync(leaf).isSymbolicLink()).toBe(false);
	expect(readPrivateUtf8(root, [".svelka", "cache"], "session-memory.json")).toBe("[]");
});

test("private-state IO refuses a symlinked owned directory", () => {
	const root = makeRoot();
	const redirected = join(root, "redirected");
	mkdirSync(redirected);
	mkdirSync(join(root, ".svelka"));
	symlinkSync(redirected, join(root, ".svelka", "cache"));
	writeFileSync(join(redirected, "session-memory.json"), "secret", "utf8");

	expect(readPrivateUtf8(root, [".svelka", "cache"], "session-memory.json")).toBeNull();
	expect(writePrivateUtf8(root, [".svelka", "cache"], "session-memory.json", "safe")).toBe(false);
	expect(readFileSync(join(redirected, "session-memory.json"), "utf8")).toBe("secret");
});


test("private-state reads can reject an oversized trusted leaf before reading it", () => {
	const root = makeRoot();
	const dir = join(root, ".svelka", "cache");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "session-memory.json"), "x".repeat(1025), "utf8");

	expect(
		readPrivateUtf8(root, [".svelka", "cache"], "session-memory.json", 1024),
	).toBeNull();
	expect(
		readPrivateUtf8(root, [".svelka", "cache"], "session-memory.json", 2048),
	).toBe("x".repeat(1025));
});
