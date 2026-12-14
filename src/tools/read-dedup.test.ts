import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTool } from "./read.ts";
import type { ToolContext } from "./types.ts";

describe("readTool duplicate-read suppression", () => {
	let tempDir: string;
	let filePath: string;
	let ctx: ToolContext;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "nakata-read-dedup-test-"));
		filePath = join(tempDir, "sample.ts");
		const lines = Array.from({ length: 80 }, (_, i) => `line ${i + 1}: export const item_${i} = "payload_${i.toString().repeat(5)}";`);
		writeFileSync(filePath, lines.join("\n") + "\n");
		ctx = {
			cwd: tempDir,
			env: {},
			readFileState: new Map(),
			readRangeState: new Set(),
		};
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	test("first read returns full content, second identical read returns dedup notice", async () => {
		const res1 = await readTool.execute({ file_path: "sample.ts" }, ctx);
		expect(res1.isError).toBeFalsy();
		expect(res1.content).toContain("1\tline 1: export const item_0");
		expect(res1.content).toContain("2\tline 2: export const item_1");

		// Second read: identical range and mtime
		const res2 = await readTool.execute({ file_path: "sample.ts" }, ctx);
		expect(res2.isError).toBeFalsy();
		expect(res2.content).toContain("File content unchanged since previous read: sample.ts");
		expect(res2.content).toContain("Full content is already present in conversation history above.");

		// Read-before-edit state is still preserved
		expect(ctx.readFileState.size).toBeGreaterThan(0);
	});

	test("small files below MIN_DEDUP_CHARS always return full content", async () => {
		const smallFile = join(tempDir, "small.txt");
		writeFileSync(smallFile, "short 1\nshort 2\n");
		const r1 = await readTool.execute({ file_path: "small.txt" }, ctx);
		expect(r1.content).toContain("1\tshort 1");
		const r2 = await readTool.execute({ file_path: "small.txt" }, ctx);
		expect(r2.content).toContain("1\tshort 1");
		expect(r2.content).not.toContain("File content unchanged");
	});

	test("different line range returns full content for that range", async () => {
		// Read lines 1-2
		const res1 = await readTool.execute({ file_path: "sample.ts", offset: 1, limit: 2 }, ctx);
		expect(res1.content).toContain("1\tline 1: export const item_0");
		expect(res1.content).toContain("2\tline 2: export const item_1");
		expect(res1.content).not.toContain("3\tline 3");

		// Read line 3 (different range)
		const res2 = await readTool.execute({ file_path: "sample.ts", offset: 3, limit: 1 }, ctx);
		expect(res2.content).toContain("3\tline 3: export const item_2");
		expect(res2.content).not.toContain("File content unchanged");
	});

	test("file modification invalidates dedup cache and yields fresh content", async () => {
		await readTool.execute({ file_path: "sample.ts" }, ctx);

		// Modify file content and mtime with >2KB content
		await new Promise((r) => setTimeout(r, 50));
		const updated = Array.from({ length: 80 }, (_, i) => `updated ${i + 1}: export const new_${i} = "new_payload_${i.toString().repeat(5)}";`);
		writeFileSync(filePath, updated.join("\n") + "\n");

		const res = await readTool.execute({ file_path: "sample.ts" }, ctx);
		expect(res.content).toContain("updated 1: export const new_0");
		expect(res.content).not.toContain("File content unchanged");
	});
});
