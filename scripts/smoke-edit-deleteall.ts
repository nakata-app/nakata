#!/usr/bin/env bun

// Regression lock for the replace_all deletion bug: deleting all occurrences of a
// string that appears BOTH line-terminated and mid-line must remove every one.
// The old trailing-newline-strip path only removed `old + "\n"` occurrences, so a
// mid-line occurrence silently survived and the file still contained old_string.
// Drives the real Edit + MultiEdit tools end-to-end on a temp file.

import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editTool } from "../src/tools/edit.ts";
import { multieditTool } from "../src/tools/multiedit.ts";
import type { ToolContext } from "../src/tools/types.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, extra = ""): void {
	if (cond) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name} ${extra}`); }
}

function ctxFor(dir: string, file: string, content: string): ToolContext {
	const mtime = statSync(file).mtimeMs;
	return {
		cwd: dir,
		env: {},
		readFileState: new Map([[file, { content, timestamp: mtime }]]),
	} as unknown as ToolContext;
}

async function main(): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "svelka-edit-"));

	// ── Edit: replace_all delete, occurrence both line-terminated and mid-line ──
	{
		const f = join(dir, "a.txt");
		const before = "foo\nfoo bar foo\n";
		writeFileSync(f, before);
		const r = await editTool.execute(
			{ file_path: f, old_string: "foo", new_string: "", replace_all: true },
			ctxFor(dir, f, before),
		);
		const after = readFileSync(f, "utf8");
		check("Edit delete-all: not an error", !r.isError, JSON.stringify(r.content).slice(0, 120));
		check("Edit delete-all: NO occurrence of old_string survives", !after.includes("foo"), `after=${JSON.stringify(after)}`);
	}

	// ── MultiEdit: same, one delete-all edit in a batch ─────────────────────────
	{
		const f = join(dir, "b.txt");
		const before = "x foo y\nfoo\nzfoo\n";
		writeFileSync(f, before);
		const r = await multieditTool.execute(
			{ file_path: f, edits: [{ old_string: "foo", new_string: "", replace_all: true }] },
			ctxFor(dir, f, before),
		);
		const after = readFileSync(f, "utf8");
		check("MultiEdit delete-all: not an error", !r.isError, JSON.stringify(r.content).slice(0, 120));
		check("MultiEdit delete-all: NO occurrence survives", !after.includes("foo"), `after=${JSON.stringify(after)}`);
	}

	// ── Sanity: replace_all with a real replacement still works ─────────────────
	{
		const f = join(dir, "c.txt");
		const before = "a foo b\nfoo\n";
		writeFileSync(f, before);
		await editTool.execute(
			{ file_path: f, old_string: "foo", new_string: "BAR", replace_all: true },
			ctxFor(dir, f, before),
		);
		const after = readFileSync(f, "utf8");
		check("Edit replace-all substitute: all replaced", after === "a BAR b\nBAR\n", `after=${JSON.stringify(after)}`);
	}

	console.error(`\nsmoke-edit-deleteall: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
