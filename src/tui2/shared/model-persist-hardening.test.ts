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
import { loadModelName, saveModelName } from "./modelPersist.ts";

const roots: string[] = [];
function tempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "svelka-model-pref-"));
	roots.push(root);
	return root;
}

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("TUI model preference persistence hardening", () => {
	test("saving replaces a symlink leaf without truncating its target", () => {
		const root = tempRoot();
		const stateDir = join(root, ".svelka");
		mkdirSync(stateDir, { recursive: true });
		const target = join(root, "unrelated.txt");
		writeFileSync(target, "do-not-touch", "utf8");
		const modelPath = join(stateDir, "model");
		symlinkSync(target, modelPath);

		expect(saveModelName("fixture/model", root)).toBe(true);

		expect(readFileSync(target, "utf8")).toBe("do-not-touch");
		expect(lstatSync(modelPath).isSymbolicLink()).toBe(false);
		expect(loadModelName(root)).toBe("fixture/model");
	});

	test("loading refuses a symlink leaf instead of treating target contents as a model id", () => {
		const root = tempRoot();
		const stateDir = join(root, ".svelka");
		mkdirSync(stateDir, { recursive: true });
		const target = join(root, "secret.txt");
		writeFileSync(target, "private-model-shaped-content", "utf8");
		symlinkSync(target, join(stateDir, "model"));

		expect(loadModelName(root)).toBeUndefined();
		expect(readFileSync(target, "utf8")).toBe("private-model-shaped-content");
	});

	test("accepts only the .svelka -> sibling .nakata compatibility alias", () => {
		const root = tempRoot();
		mkdirSync(join(root, ".nakata"));
		symlinkSync(".nakata", join(root, ".svelka"));
		expect(saveModelName("gpt-6-sol", root)).toBe(true);
		expect(readFileSync(join(root, ".nakata", "model"), "utf8")).toBe("gpt-6-sol");
		expect(loadModelName(root)).toBe("gpt-6-sol");
	});

	test("a symlinked state directory is neither read nor written", () => {
		const root = tempRoot();
		const redirected = join(root, "redirected");
		mkdirSync(redirected);
		writeFileSync(join(redirected, "model"), "stolen/model", "utf8");
		symlinkSync(redirected, join(root, ".svelka"));

		expect(loadModelName(root)).toBeUndefined();
		expect(saveModelName("new/model", root)).toBe(false);
		expect(readFileSync(join(redirected, "model"), "utf8")).toBe("stolen/model");
	});
});
