import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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
});
