import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { globTool, HOME_SKIP_DIRS } from "./glob.ts";

describe("globTool async & macOS TCC home safety", () => {
	test("HOME_SKIP_DIRS covers macOS TCC protected folders", () => {
		for (const dir of ["Desktop", "Documents", "Downloads", "Library", "Movies", "Music", "Pictures"]) {
			expect(HOME_SKIP_DIRS.has(dir)).toBe(true);
		}
	});

	test("returns cancelled immediately when AbortSignal is already aborted", async () => {
		const tmp = mkdtempSync(join(tmpdir(), "glob-abort-"));
		try {
			writeFileSync(join(tmp, "a.ts"), "export const a = 1;\n");
			const ac = new AbortController();
			ac.abort();
			const res = await globTool.execute(
				{ pattern: "**/*.ts" },
				{ cwd: tmp, env: {}, signal: ac.signal, readFileState: new Map() },
			);
			expect(res.isError).toBe(true);
			expect(res.content).toContain("cancelled");
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});

	test("finds nested files asynchronously and skips node_modules by default", async () => {
		const tmp = mkdtempSync(join(tmpdir(), "glob-async-"));
		try {
			mkdirSync(join(tmp, "src"), { recursive: true });
			mkdirSync(join(tmp, "node_modules/pkg"), { recursive: true });
			writeFileSync(join(tmp, "src/worker.js"), "export default 1;\n");
			writeFileSync(join(tmp, "node_modules/pkg/worker.js"), "export default 2;\n");
			const res = await globTool.execute(
				{ pattern: "**/worker.js" },
				{ cwd: tmp, env: {}, signal: new AbortController().signal, readFileState: new Map() },
			);
			expect(res.isError).toBeFalsy();
			expect(res.content).toBe("src/worker.js");
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});

	test("keeps the newest files when matches exceed the 100-file cap", async () => {
		const tmp = mkdtempSync(join(tmpdir(), "glob-mtime-"));
		try {
			const base = Date.now() - 200 * 86_400_000;
			for (let i = 0; i < 130; i++) {
				const file = join(tmp, `f${String(i).padStart(3, "0")}.ts`);
				writeFileSync(file, `export const v${i} = ${i};\n`);
				utimesSync(file, new Date(base + i * 86_400_000), new Date(base + i * 86_400_000));
			}
			const res = await globTool.execute(
				{ pattern: "**/*.ts" },
				{ cwd: tmp, env: {}, signal: new AbortController().signal, readFileState: new Map() },
			);
			expect(res.isError).toBeFalsy();
			const lines = String(res.content).split("\n").filter((l) => l.endsWith(".ts"));
			expect(lines).toHaveLength(100);
			expect(lines[0]).toBe("f129.ts");
			expect(lines).not.toContain("f000.ts");
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});
});

describe("globTool root-filesystem guard for absolute patterns", () => {
	test("refuses an absolute pattern whose static base is the filesystem root", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "nk-glob-root-"));
		try {
			writeFileSync(join(cwd, "a.ts"), "x");
			const ctx = { cwd } as unknown as Parameters<typeof globTool.execute>[1];
			const res = await globTool.execute({ pattern: "/*.ts" }, ctx);
			expect(res.isError).toBe(true);
			expect(res.content).toContain("Path cannot be the root filesystem");
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});
