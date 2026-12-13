#!/usr/bin/env bun
// Smoke test: the write tools (Write, Edit, MultiEdit), the highest-blast-radius
// core tools (they MUTATE files) and previously untested. Covers the happy paths
// plus the load-bearing guards: read-before-write, old_string uniqueness/not-found,
// no-op rejection, parent-dir creation, and MultiEdit sequential application.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import { editTool } from "../src/tools/edit.ts";
import { multieditTool } from "../src/tools/multiedit.ts";
import type { ToolContext } from "../src/tools/types.ts";
import { writeTool } from "../src/tools/write.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

function newCtx(cwd: string): ToolContext {
	return { cwd, env: {}, readFileState: new Map() };
}
// Simulate a prior Read so the read-before-write guard passes. Far-future
// timestamp so the staleness check never trips; matching content as the fallback.
function markRead(ctx: ToolContext, absPath: string, content: string): void {
	ctx.readFileState.set(normalize(absPath), { content, timestamp: 8e15 });
}
function read(p: string): string {
	return readFileSync(p, "utf8");
}

async function main(): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), "svelka-wtools-"));
	try {
		// ── Write ────────────────────────────────────────────────────────────────
		{
			const ctx = newCtx(root);
			const p = join(root, "new.ts");
			const r = await writeTool.execute({ file_path: p, content: "hello" }, ctx);
			check("Write creates a new file", !r.isError && read(p) === "hello");
		}
		{
			const ctx = newCtx(root);
			const p = join(root, "deep", "a", "b.ts");
			const r = await writeTool.execute({ file_path: p, content: "x" }, ctx);
			check("Write creates missing parent dirs", !r.isError && read(p) === "x");
		}
		{
			const ctx = newCtx(root);
			const p = join(root, "exists.ts");
			writeFileSync(p, "orig");
			const r = await writeTool.execute({ file_path: p, content: "new" }, ctx);
			check(
				"Write to an existing file WITHOUT a prior read is refused",
				Boolean(r.isError) && read(p) === "orig",
			);
		}
		{
			const ctx = newCtx(root);
			const p = join(root, "exists2.ts");
			writeFileSync(p, "orig");
			markRead(ctx, p, "orig");
			const r = await writeTool.execute({ file_path: p, content: "new" }, ctx);
			check(
				"Write overwrites an existing file after a prior read",
				!r.isError && read(p) === "new",
			);
		}
		{
			const ctx = newCtx(root);
			const r = await writeTool.execute({ file_path: join(root, "bad.ts"), content: 123 }, ctx);
			check("Write rejects non-string content", Boolean(r.isError));
		}
		{
			const ctx = newCtx(root);
			const r = await writeTool.execute({ file_path: "   ", content: "x" }, ctx);
			check("Write rejects an empty file_path", Boolean(r.isError));
		}

		// ── Edit ─────────────────────────────────────────────────────────────────
		{
			const ctx = newCtx(root);
			const p = join(root, "e1.ts");
			writeFileSync(p, "foo bar");
			markRead(ctx, p, "foo bar");
			const r = await editTool.execute({ file_path: p, old_string: "bar", new_string: "baz" }, ctx);
			check("Edit replaces a unique string", !r.isError && read(p) === "foo baz");
		}
		{
			const ctx = newCtx(root);
			const p = join(root, "e2.ts");
			writeFileSync(p, "abc");
			markRead(ctx, p, "abc");
			const r = await editTool.execute({ file_path: p, old_string: "zzz", new_string: "q" }, ctx);
			check("Edit refuses when old_string is not found", Boolean(r.isError) && read(p) === "abc");
		}
		{
			const ctx = newCtx(root);
			const p = join(root, "e3.ts");
			writeFileSync(p, "x x x");
			markRead(ctx, p, "x x x");
			const r = await editTool.execute({ file_path: p, old_string: "x", new_string: "y" }, ctx);
			check(
				"Edit refuses a non-unique old_string without replace_all",
				Boolean(r.isError) && read(p) === "x x x",
			);
		}
		{
			const ctx = newCtx(root);
			const p = join(root, "e4.ts");
			writeFileSync(p, "x x x");
			markRead(ctx, p, "x x x");
			const r = await editTool.execute(
				{ file_path: p, old_string: "x", new_string: "y", replace_all: true },
				ctx,
			);
			check("Edit replace_all replaces every occurrence", !r.isError && read(p) === "y y y");
		}
		{
			const ctx = newCtx(root);
			const p = join(root, "e5.ts");
			writeFileSync(p, "data");
			markRead(ctx, p, "data");
			const r = await editTool.execute({ file_path: p, old_string: "same", new_string: "same" }, ctx);
			check("Edit rejects a no-op (old === new)", Boolean(r.isError));
		}
		{
			const ctx = newCtx(root);
			const p = join(root, "e6.ts");
			writeFileSync(p, "hello");
			const r = await editTool.execute({ file_path: p, old_string: "hello", new_string: "bye" }, ctx);
			check(
				"Edit on an existing file WITHOUT a prior read is refused",
				Boolean(r.isError) && read(p) === "hello",
			);
		}

		// ── Edit: the subtle contracts the happy-path block never exercised ───────
		// edit.ts documents four load-bearing behaviors (header lines 12-15) that
		// had zero coverage: quote normalization, literal $-replacement, empty-
		// old_string file creation, and the delete trailing-newline strip (plus
		// CRLF normalization). Each is a quiet corruption risk if it regresses.
		// Outputs probe-captured first.
		{
			const ctx = newCtx(root);
			const p = join(root, "e7.ts");
			const LDQ = "“"; // left curly double quote
			const RDQ = "”"; // right curly double quote
			const orig = `say ${LDQ}hi${RDQ} done`;
			writeFileSync(p, orig);
			markRead(ctx, p, orig);
			// old_string uses STRAIGHT quotes but matches the file's CURLY quotes,
			// and new_string re-acquires the file's curly style on the way out.
			const r = await editTool.execute({ file_path: p, old_string: '"hi"', new_string: '"bye"' }, ctx);
			check(
				"Edit matches across curly/straight quotes and restores the curly style",
				!r.isError && read(p) === `say ${LDQ}bye${RDQ} done`,
			);
		}
		{
			const ctx = newCtx(root);
			const p = join(root, "e8.ts");
			writeFileSync(p, "VALUE");
			markRead(ctx, p, "VALUE");
			// $& / $1 / $$ must stay LITERAL (fn-based replace), not expand as
			// String.replace backrefs, or any edit inserting them corrupts the file.
			const r = await editTool.execute({ file_path: p, old_string: "VALUE", new_string: "$& and $1 and $$" }, ctx);
			check("Edit treats $&/$1/$$ in new_string as literal text", !r.isError && read(p) === "$& and $1 and $$");
		}
		{
			const ctx = newCtx(root);
			const p = join(root, "e8b.ts");
			writeFileSync(p, "AA xx AA");
			markRead(ctx, p, "AA xx AA");
			// The replace_all path is a SEPARATE call site (content.replaceAll with its
			// own fn-form). The single-replace test above can't catch a regression that
			// drops the fn-form on the replace_all branch only: there, a string-form
			// "$&" would expand to the matched text per occurrence ("AA! xx AA!").
			const r = await editTool.execute({ file_path: p, old_string: "AA", new_string: "$&!", replace_all: true }, ctx);
			check("Edit replace_all treats $& in new_string as literal text", !r.isError && read(p) === "$&! xx $&!");
		}
		{
			const ctx = newCtx(root);
			const p = join(root, "e8c.ts");
			writeFileSync(p, "q q");
			markRead(ctx, p, "q q");
			// "$$" in the string-form would collapse to a single "$" per occurrence
			// ("$ $"); the fn-form keeps both literal.
			const r = await editTool.execute({ file_path: p, old_string: "q", new_string: "$$", replace_all: true }, ctx);
			check("Edit replace_all treats $$ in new_string as literal text", !r.isError && read(p) === "$$ $$");
		}
		{
			const ctx = newCtx(root);
			const p = join(root, "e9-create.ts");
			// Empty old_string on a MISSING file is the file-creation path.
			const r = await editTool.execute({ file_path: p, old_string: "", new_string: "made" }, ctx);
			check("Edit with an empty old_string creates a missing file", !r.isError && read(p) === "made");
		}
		{
			const ctx = newCtx(root);
			const p = join(root, "e10.ts");
			writeFileSync(p, "already");
			markRead(ctx, p, "already");
			// Empty old_string on a NON-empty file must be refused (cannot create over content).
			const r = await editTool.execute({ file_path: p, old_string: "", new_string: "x" }, ctx);
			check("Edit with an empty old_string on a non-empty file is refused", Boolean(r.isError) && read(p) === "already");
		}
		{
			const ctx = newCtx(root);
			const p = join(root, "e11.ts");
			writeFileSync(p, "line\n");
			markRead(ctx, p, "line\n");
			// Deleting a line (new_string "") strips its trailing newline too.
			const r = await editTool.execute({ file_path: p, old_string: "line", new_string: "" }, ctx);
			check("Edit deleting a line strips its trailing newline", !r.isError && read(p) === "");
		}
		{
			const ctx = newCtx(root);
			const p = join(root, "e11b.ts");
			writeFileSync(p, "x\ny\n");
			markRead(ctx, p, "x\ny\n");
			// The strip is guarded by !oldString.endsWith("\n"): when old_string ALREADY
			// carries its newline, the code must take the plain-replace branch. If that
			// guard regressed, it would search "x\n\n" (not present) and silently no-op
			// the deletion, leaving the file unchanged.
			const r = await editTool.execute({ file_path: p, old_string: "x\n", new_string: "" }, ctx);
			check("Edit deleting an old_string that already ends with a newline does not silently no-op", !r.isError && read(p) === "y\n");
		}
		{
			const ctx = newCtx(root);
			const p = join(root, "e11c.ts");
			writeFileSync(p, "abXcd");
			markRead(ctx, p, "abXcd");
			// The strip's other guard is originalContent.includes(old_string + "\n"):
			// a mid-content deletion with no following newline must NOT eat a newline
			// that isn't there. Only the strip-fires case was pinned above.
			const r = await editTool.execute({ file_path: p, old_string: "X", new_string: "" }, ctx);
			check("Edit deleting a substring not followed by a newline strips nothing extra", !r.isError && read(p) === "abcd");
		}
		{
			const ctx = newCtx(root);
			const p = join(root, "e12.ts");
			writeFileSync(p, "a\r\nb");
			markRead(ctx, p, "a\r\nb");
			// CRLF in file content is normalized to LF, so an LF old_string matches.
			const r = await editTool.execute({ file_path: p, old_string: "a\nb", new_string: "X" }, ctx);
			check("Edit matches an LF old_string against CRLF file content", !r.isError && read(p) === "X");
		}

		// ── MultiEdit ──────────────────────────────────────────────────────────────
		{
			const ctx = newCtx(root);
			const p = join(root, "m1.ts");
			writeFileSync(p, "alpha");
			markRead(ctx, p, "alpha");
			const r = await multieditTool.execute({ file_path: p, edits: [] }, ctx);
			check("MultiEdit rejects an empty edits array", Boolean(r.isError));
		}
		{
			const ctx = newCtx(root);
			const p = join(root, "m2.ts");
			writeFileSync(p, "one two");
			markRead(ctx, p, "one two");
			const r = await multieditTool.execute(
				{
					file_path: p,
					edits: [
						{ old_string: "one", new_string: "1" },
						{ old_string: "two", new_string: "2" },
					],
				},
				ctx,
			);
			check("MultiEdit applies multiple edits", !r.isError && read(p) === "1 2");
		}
		{
			// sequential semantics: edit 2 operates on the result of edit 1
			const ctx = newCtx(root);
			const p = join(root, "m3.ts");
			writeFileSync(p, "foo");
			markRead(ctx, p, "foo");
			const r = await multieditTool.execute(
				{
					file_path: p,
					edits: [
						{ old_string: "foo", new_string: "bar" },
						{ old_string: "bar", new_string: "baz" },
					],
				},
				ctx,
			);
			check("MultiEdit applies edits sequentially (foo->bar->baz)", !r.isError && read(p) === "baz");
		}
		{
			const ctx = newCtx(root);
			const p = join(root, "m4.ts");
			writeFileSync(p, "keep");
			const r = await multieditTool.execute(
				{ file_path: p, edits: [{ old_string: "keep", new_string: "x" }] },
				ctx,
			);
			check(
				"MultiEdit on an existing file WITHOUT a prior read is refused",
				Boolean(r.isError) && read(p) === "keep",
			);
		}
		{
			// Atomicity (the tool's headline contract): edits apply in-memory and the
			// file is written once; if a later edit fails the batch aborts and the file
			// is left byte-for-byte unchanged, with no partial write of edit 1.
			const ctx = newCtx(root);
			const p = join(root, "m5.ts");
			writeFileSync(p, "one two");
			markRead(ctx, p, "one two");
			const r = await multieditTool.execute(
				{
					file_path: p,
					edits: [
						{ old_string: "one", new_string: "1" },
						{ old_string: "NOPE", new_string: "x" },
					],
				},
				ctx,
			);
			check("MultiEdit aborts the whole batch and leaves the file unchanged when an edit fails", Boolean(r.isError) && read(p) === "one two");
		}
		{
			const ctx = newCtx(root);
			const p = join(root, "m6.ts");
			writeFileSync(p, "a\r\nb\r\nc");
			markRead(ctx, p, "a\r\nb\r\nc");
			// CRLF line endings are folded for matching and restored on write.
			const r = await multieditTool.execute({ file_path: p, edits: [{ old_string: "b", new_string: "B" }] }, ctx);
			check("MultiEdit restores CRLF line endings on write", !r.isError && read(p) === "a\r\nB\r\nc");
		}
		{
			const ctx = newCtx(root);
			const p = join(root, "m6b.ts");
			writeFileSync(p, "VALUE AA AA");
			markRead(ctx, p, "VALUE AA AA");
			// MultiEdit carries its OWN copy of the fn-form replace (applyEditToContent),
			// so the edit.ts $-literal tests don't protect it. Pin both branches here:
			// a plain replace with $&/$$ and a replace_all with $& (string-form would
			// expand $& to the match per occurrence).
			const r = await multieditTool.execute(
				{
					file_path: p,
					edits: [
						{ old_string: "VALUE", new_string: "$& $$" },
						{ old_string: "AA", new_string: "$&!", replace_all: true },
					],
				},
				ctx,
			);
			check("MultiEdit treats $&/$$ in new_string as literal on both replace paths", !r.isError && read(p) === "$& $$ $&! $&!");
		}
		{
			const ctx = newCtx(root);
			const p = join(root, "m6c.ts");
			writeFileSync(p, "x\ny\n");
			markRead(ctx, p, "x\ny\n");
			// MultiEdit's strip guard (!old.endsWith("\n")) is its own copy too. Deleting
			// an old_string that already ends with a newline must take the plain-replace
			// branch, not silently no-op by searching old+"\n\n".
			const r = await multieditTool.execute({ file_path: p, edits: [{ old_string: "x\n", new_string: "" }] }, ctx);
			check("MultiEdit deleting an old_string that already ends with a newline does not silently no-op", !r.isError && read(p) === "y\n");
		}
		{
			const ctx = newCtx(root);
			const p = join(root, "m7.ts");
			writeFileSync(p, "x x | y");
			markRead(ctx, p, "x x | y");
			// Per-edit replace_all, then a later unique edit on the result.
			const r = await multieditTool.execute(
				{
					file_path: p,
					edits: [
						{ old_string: "x", new_string: "z", replace_all: true },
						{ old_string: "y", new_string: "Y" },
					],
				},
				ctx,
			);
			check("MultiEdit honors per-edit replace_all alongside a later unique edit", !r.isError && read(p) === "z z | Y");
		}
		{
			const ctx = newCtx(root);
			const p = join(root, "m8.ts");
			writeFileSync(p, "keep");
			markRead(ctx, p, "keep");
			const r = await multieditTool.execute({ file_path: p, edits: [{ old_string: "keep", new_string: "keep" }] }, ctx);
			check("MultiEdit rejects a no-op edit (old === new) and leaves the file unchanged", Boolean(r.isError) && read(p) === "keep");
		}
		{
			const ctx = newCtx(root);
			const p = join(root, "m9-missing.ts");
			// MultiEdit does not create files; a missing target is an error.
			const r = await multieditTool.execute({ file_path: p, edits: [{ old_string: "a", new_string: "b" }] }, ctx);
			check("MultiEdit refuses a missing file (no creation)", Boolean(r.isError));
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
	console.error(`\nsmoke-write-tools: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
