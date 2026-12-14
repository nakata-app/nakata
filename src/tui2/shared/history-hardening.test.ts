import { afterEach, describe, expect, test } from "bun:test";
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
import { appendHistory, loadHistory } from "./history.ts";

const roots: string[] = [];
function tempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "svelka-history-"));
	roots.push(root);
	return root;
}

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("TUI prompt history persistence hardening", () => {
	test("does not read a symlink target and replaces only the history leaf", () => {
		const root = tempRoot();
		const stateDir = join(root, ".svelka");
		mkdirSync(stateDir, { recursive: true });
		const target = join(root, "unrelated.txt");
		const original = `${JSON.stringify("private target contents")}\n`;
		writeFileSync(target, original, "utf8");
		const history = join(stateDir, "history");
		symlinkSync(target, history);

		expect(loadHistory(root)).toEqual([]);
		appendHistory("new prompt", root);

		expect(readFileSync(target, "utf8")).toBe(original);
		expect(lstatSync(history).isSymbolicLink()).toBe(false);
		expect(loadHistory(root)).toEqual(["new prompt"]);
	});

	test("refuses a symlinked .svelka directory", () => {
		const root = tempRoot();
		const redirected = join(root, "redirected");
		mkdirSync(redirected, { recursive: true });
		symlinkSync(redirected, join(root, ".svelka"), "dir");

		appendHistory("must stay out", root);

		expect(loadHistory(root)).toEqual([]);
		expect(() => readFileSync(join(redirected, "history"), "utf8")).toThrow();
	});
	test("bounds persisted entries to the same 64k tail recalled by the TUI", () => {
		const root = tempRoot();
		const huge = `prefix-${"x".repeat(80_000)}-tail`;
		appendHistory(huge, root);
		const loaded = loadHistory(root);
		expect(loaded).toHaveLength(1);
		expect(loaded[0]!.length).toBe(64_000);
		expect(loaded[0]!.endsWith("-tail")).toBe(true);
		expect(loaded[0]!.startsWith("prefix-")).toBe(false);
	});

	test("reads only the bounded tail of an oversized history file", () => {
		const root = tempRoot();
		const stateDir = join(root, ".svelka");
		mkdirSync(stateDir, { recursive: true });
		const history = join(stateDir, "history");
		writeFileSync(
			history,
			`${"x".repeat(8 * 1024 * 1024 + 1024)}\n${JSON.stringify("latest")}\n`,
			"utf8",
		);
		expect(loadHistory(root)).toEqual(["latest"]);
	});

});
