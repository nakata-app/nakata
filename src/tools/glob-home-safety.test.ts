import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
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

describe("globTool gitignore, symlink safety, deterministic sort, and error paths", () => {
	test("respects root and nested .gitignore when SVELKA_GLOB_NO_IGNORE=false and skips symlink loops", async () => {
		const tmp = mkdtempSync(join(tmpdir(), "glob-ignore-"));
		const prevNoIgnore = process.env.SVELKA_GLOB_NO_IGNORE;
		try {
			process.env.SVELKA_GLOB_NO_IGNORE = "false";
			mkdirSync(join(tmp, "dist"), { recursive: true });
			mkdirSync(join(tmp, "src/sub"), { recursive: true });
			mkdirSync(join(tmp, "src/ignored-sub"), { recursive: true });
			writeFileSync(join(tmp, ".gitignore"), "dist/\n*.log\n/root-only.ts\n@(tmp|cache)-*.ts\n");
			writeFileSync(join(tmp, "src/.gitignore"), "# comment only\n\nignored-sub/\n");
			writeFileSync(join(tmp, "dist/bundle.ts"), "x");
			writeFileSync(join(tmp, "root-only.ts"), "x");
			writeFileSync(join(tmp, "tmp-skip.ts"), "x");
			writeFileSync(join(tmp, "src/cache-skip.ts"), "x");
			writeFileSync(join(tmp, "src/root-only.ts"), "x"); // not anchored to root -> included
			writeFileSync(join(tmp, "src/app.log"), "x");
			writeFileSync(join(tmp, "src/sub/keep.ts"), "x");
			writeFileSync(join(tmp, "src/ignored-sub/skip.ts"), "x");
			// Symlink loop + symlinked file must both be skipped safely.
			symlinkSync(tmp, join(tmp, "src/loop"));
			symlinkSync(join(tmp, "src/sub/keep.ts"), join(tmp, "src/sub/link.ts"));

			const res = await globTool.execute(
				{ pattern: "**/*" },
				{ cwd: tmp, env: {}, signal: new AbortController().signal, readFileState: new Map() },
			);
			expect(res.isError).toBeFalsy();
			const lines = String(res.content).split("\n").sort();
			expect(lines).toEqual([
				".gitignore",
				"src/.gitignore",
				"src/root-only.ts",
				"src/sub/keep.ts",
			]);
		} finally {
			if (prevNoIgnore === undefined) delete process.env.SVELKA_GLOB_NO_IGNORE;
			else process.env.SVELKA_GLOB_NO_IGNORE = prevNoIgnore;
			rmSync(tmp, { recursive: true, force: true });
		}
	});

	test("sorts equal-mtime files deterministically and rejects missing or file paths", async () => {
		const tmp = mkdtempSync(join(tmpdir(), "glob-sort-"));
		try {
			const fixed = new Date("2026-01-01T00:00:00Z");
			for (const name of ["z.ts", "a.ts", "m.ts"]) {
				const p = join(tmp, name);
				writeFileSync(p, name);
				utimesSync(p, fixed, fixed);
			}
			const ctx = { cwd: tmp, env: {}, signal: new AbortController().signal, readFileState: new Map() };
			const ok = await globTool.execute({ pattern: "*.ts" }, ctx);
			expect(ok.content).toBe("a.ts\nm.ts\nz.ts");

			const missing = await globTool.execute({ pattern: "*.ts", path: "does-not-exist" }, ctx);
			expect(missing.isError).toBe(true);
			expect(missing.content).toContain("Directory does not exist");

			const notDir = await globTool.execute({ pattern: "*.ts", path: "a.ts" }, ctx);
			expect(notDir.isError).toBe(true);
			expect(notDir.content).toContain("Path is not a directory");
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});
});
