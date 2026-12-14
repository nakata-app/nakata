import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editTool } from "./edit.ts";
import { freshReadError, READ_REQUIRED_MESSAGE, recordFileState, STALE_READ_MESSAGE } from "./file-state.ts";
import { multieditTool } from "./multiedit.ts";
import { notebookEditTool } from "./notebook-edit.ts";
import { readTool } from "./read.ts";
import type { ToolContext, ToolResultData } from "./types.ts";
import { writeTool } from "./write.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function workspace(): { dir: string; ctx: ToolContext } {
	const dir = mkdtempSync(join(tmpdir(), "file-state-"));
	dirs.push(dir);
	return { dir, ctx: { cwd: dir, env: {}, readFileState: new Map() } as unknown as ToolContext };
}

/** Move the mtime forward without touching the bytes (cloud sync, antivirus). */
function touchLater(path: string): void {
	const later = new Date(statSync(path).mtimeMs + 5_000);
	utimesSync(path, later, later);
}

const notebook = JSON.stringify({
	cells: [{ cell_type: "code", id: "c1", source: ["print(1)"], metadata: {}, outputs: [], execution_count: null }],
	metadata: {}, nbformat: 4, nbformat_minor: 5,
}, null, 1);

type Writer = { name: string; file: string; initial: string; run: (ctx: ToolContext, path: string) => Promise<ToolResultData> };
const writers: Writer[] = [
	{ name: "Edit", file: "a.txt", initial: "alpha\n", run: (ctx, path) => editTool.execute({ file_path: path, old_string: "alpha", new_string: "beta" }, ctx) },
	{ name: "Write", file: "a.txt", initial: "alpha\n", run: (ctx, path) => writeTool.execute({ file_path: path, content: "beta\n" }, ctx) },
	{ name: "MultiEdit", file: "a.txt", initial: "alpha\n", run: (ctx, path) => multieditTool.execute({ file_path: path, edits: [{ old_string: "alpha", new_string: "beta" }] }, ctx) },
	{ name: "NotebookEdit", file: "n.ipynb", initial: notebook, run: (ctx, path) => notebookEditTool.execute({ notebook_path: path, cell_id: "c1", new_source: "print(2)" }, ctx) },
];

// The read-before-write contract every file-mutating tool shares.
describe("read-before-write contract", () => {
	for (const writer of writers) {
		const setup = () => {
			const { dir, ctx } = workspace();
			const path = join(dir, writer.file);
			writeFileSync(path, writer.initial);
			return { ctx, path };
		};

		test(`${writer.name} refuses an existing file that was not read`, async () => {
			const { ctx, path } = setup();
			const result = await writer.run(ctx, path);
			expect(result.isError).toBe(true);
			expect(result.content).toMatch(/has not been read yet/);
		});

		test(`${writer.name} writes after a read`, async () => {
			const { ctx, path } = setup();
			await readTool.execute({ file_path: path }, ctx);
			const result = await writer.run(ctx, path);
			expect(result.isError ?? false).toBe(false);
		});

		test(`${writer.name} refuses a file that changed on disk after the read`, async () => {
			const { ctx, path } = setup();
			await readTool.execute({ file_path: path }, ctx);
			writeFileSync(path, writer.initial.replace("alpha", "gamma").replace("print(1)", "print(9)"));
			touchLater(path);
			const result = await writer.run(ctx, path);
			expect(result.isError).toBe(true);
			expect(result.content).toMatch(/modified since read/);
		});

		test(`${writer.name} allows a pure mtime bump`, async () => {
			const { ctx, path } = setup();
			await readTool.execute({ file_path: path }, ctx);
			touchLater(path);
			const result = await writer.run(ctx, path);
			expect(result.isError ?? false).toBe(false);
		});
	}

	test("CRLF files survive an mtime-only bump", async () => {
		const { dir, ctx } = workspace();
		const path = join(dir, "crlf.txt");
		writeFileSync(path, "alpha\r\nomega\r\n");
		await readTool.execute({ file_path: path }, ctx);
		touchLater(path);
		const result = await editTool.execute({ file_path: path, old_string: "alpha", new_string: "beta" }, ctx);
		expect(result.isError ?? false).toBe(false);
	});
});

describe("file-state helpers", () => {
	test("freshReadError: unread, fresh, mtime-only and changed", () => {
		const { ctx } = workspace();
		expect(freshReadError(ctx, "/x/a.txt", { content: "a" })).toBe(READ_REQUIRED_MESSAGE);
		ctx.readFileState.set("/x/a.txt", { content: "a\nb", timestamp: 100 });
		expect(freshReadError(ctx, "/x/a.txt", { content: "a\nb", mtimeMs: 100 })).toBeNull();
		expect(freshReadError(ctx, "/x/a.txt", { content: "a\r\nb", mtimeMs: 200 })).toBeNull();
		expect(freshReadError(ctx, "/x/a.txt", { content: "a\nc", mtimeMs: 200 })).toBe(STALE_READ_MESSAGE);
		expect(freshReadError(ctx, "/x/./a.txt", { content: "a\nb" })).toBeNull();
	});

	test("recordFileState stores normalized content and the floored mtime", async () => {
		const { dir, ctx } = workspace();
		const path = join(dir, "r.txt");
		writeFileSync(path, "x\r\ny");
		await recordFileState(ctx, path, "x\r\ny");
		expect(ctx.readFileState.get(path)).toEqual({ content: "x\ny", timestamp: Math.floor(statSync(path).mtimeMs) });
	});
});
