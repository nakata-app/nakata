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
import { loadThemeName, saveThemeName } from "./theme.ts";

const roots: string[] = [];
function tempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "svelka-theme-pref-"));
	roots.push(root);
	return root;
}

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("theme save replaces a symlink leaf without touching its target", () => {
	const root = tempRoot();
	const stateDir = join(root, ".nakata");
	mkdirSync(stateDir, { recursive: true });
	const target = join(root, "unrelated.txt");
	writeFileSync(target, "do-not-touch", "utf8");
	const leaf = join(stateDir, "theme");
	symlinkSync(target, leaf);

	expect(saveThemeName("cobalt", root)).toBe(true);
	expect(readFileSync(target, "utf8")).toBe("do-not-touch");
	expect(lstatSync(leaf).isSymbolicLink()).toBe(false);
	expect(loadThemeName(root)).toBe("cobalt");
});

test("theme load refuses a symlink leaf, including legacy alias migration", () => {
	const root = tempRoot();
	const stateDir = join(root, ".nakata");
	mkdirSync(stateDir, { recursive: true });
	const target = join(root, "legacy.txt");
	writeFileSync(target, "codex", "utf8");
	symlinkSync(target, join(stateDir, "theme"));

	expect(loadThemeName(root)).toBe("ledger");
	expect(readFileSync(target, "utf8")).toBe("codex");
});

test("theme persistence refuses a symlinked state directory", () => {
	const root = tempRoot();
	const redirected = join(root, "redirected");
	mkdirSync(redirected);
	writeFileSync(join(redirected, "theme"), "sailor", "utf8");
	symlinkSync(redirected, join(root, ".nakata"));

	expect(loadThemeName(root)).toBe("ledger");
	expect(saveThemeName("cobalt", root)).toBe(false);
	expect(readFileSync(join(redirected, "theme"), "utf8")).toBe("sailor");
});


test("theme load retains a real legacy .svelka preference when canonical state is absent", () => {
	const root = tempRoot();
	const legacyDir = join(root, ".svelka");
	mkdirSync(legacyDir, { recursive: true });
	writeFileSync(join(legacyDir, "theme"), "cobalt", "utf8");
	expect(loadThemeName(root)).toBe("cobalt");
});
