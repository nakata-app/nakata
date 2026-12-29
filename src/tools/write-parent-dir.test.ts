import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureParentDir } from "./file-state.ts";
import { writeTool } from "./write.ts";
import type { ToolContext } from "./types.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
	while (cleanups.length > 0) {
		try {
			cleanups.pop()!();
		} catch {}
	}
});

describe("ensureParentDir & writeTool", () => {
	test("creates nested directories without touching read-only ancestors", async () => {
		const root = mkdtempSync(join(tmpdir(), "nakata-write-parent-"));
		const roAncestor = join(root, "ro-parent");
		const writableBase = join(roAncestor, "workspace");
		mkdirSync(writableBase, { recursive: true });
		chmodSync(roAncestor, 0o555);
		cleanups.push(() => {
			chmodSync(roAncestor, 0o755);
			rmSync(root, { recursive: true, force: true });
		});

		await ensureParentDir(writableBase);
		const nested = join(writableBase, "nested", "deep");
		await ensureParentDir(nested);
		expect(existsSync(nested)).toBe(true);
	});

	test("writeTool overwrites existing file after Read in existing dir and creates nested files", async () => {
		const ws = mkdtempSync(join(tmpdir(), "nakata-write-tool-"));
		cleanups.push(() => rmSync(ws, { recursive: true, force: true }));
		const existing = join(ws, "tags.cjs");
		writeFileSync(existing, "old\n", "utf8");

		const readFileState = new Map<string, { content: string; timestamp: number }>();
		readFileState.set(existing, { content: "old\n", timestamp: Date.now() + 1000 });
		const ctx = { cwd: ws, readFileState } as unknown as ToolContext;

		const overwrite = await writeTool.execute({ file_path: existing, content: "new\n" }, ctx);
		expect(overwrite.isError).toBeFalsy();
		expect(readFileSync(existing, "utf8")).toBe("new\n");

		const created = join(ws, "sub", "dir", "mod.cjs");
		const createRes = await writeTool.execute({ file_path: created, content: "x\n" }, ctx);
		expect(createRes.isError).toBeFalsy();
		expect(readFileSync(created, "utf8")).toBe("x\n");
	});
});
