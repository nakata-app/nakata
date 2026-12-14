#!/usr/bin/env bun
// Smoke test: the read-side core tools (Read, LS), core tools that previously
// had no unit coverage. Covers happy paths plus the boundary/error guards:
// offset/limit slicing, missing-file, not-a-file, and LS's path/ignore validation.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lsTool } from "../src/tools/ls.ts";
import { readTool } from "../src/tools/read.ts";
import type { ToolContext } from "../src/tools/types.ts";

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

function ctxFor(cwd: string): ToolContext {
	return { cwd, env: {}, readFileState: new Map() };
}

async function main(): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), "svelka-rtools-"));
	try {
		const ctx = ctxFor(root);
		const five = join(root, "five.ts");
		writeFileSync(five, "LINE1\nLINE2\nLINE3\nLINE4\nLINE5\n");

		// ── Read ───────────────────────────────────────────────────────────────
		{
			const r = await readTool.execute({ file_path: five }, ctx);
			const c = typeof r.content === "string" ? r.content : "";
			check("Read returns the whole file", !r.isError && c.includes("LINE1") && c.includes("LINE5"));
		}
		{
			const r = await readTool.execute({ file_path: five, limit: 2 }, ctx);
			const c = typeof r.content === "string" ? r.content : "";
			check("Read limit caps the number of lines", !r.isError && c.includes("LINE2") && !c.includes("LINE5"));
		}
		{
			// offset is 1-based: offset 3 starts at LINE3.
			const r = await readTool.execute({ file_path: five, offset: 3 }, ctx);
			const c = typeof r.content === "string" ? r.content : "";
			check("Read offset skips earlier lines", !r.isError && c.includes("LINE3") && !c.includes("LINE1"));
		}
		{
			// The cat -n line-number format is a load-bearing contract: 1-based
			// numbers, a tab separator, and (critically) offset reflects the real
			// file position rather than renumbering from 1. None of it was pinned;
			// the includes(content) checks above pass even if numbering regressed to
			// 0-based, a space separator, or a renumber-from-1 on offset.
			const whole = await readTool.execute({ file_path: five }, ctx);
			const wc = typeof whole.content === "string" ? whole.content : "";
			check("Read numbers lines 1-based with a tab separator", wc.startsWith("1\tLINE1\n2\tLINE2\n3\tLINE3\n4\tLINE4\n5\tLINE5"));
			const off2 = await readTool.execute({ file_path: five, offset: 3 }, ctx);
			const oc = typeof off2.content === "string" ? off2.content : "";
			check("Read offset keeps the file's own line numbers (no renumber from 1)", oc.startsWith("3\tLINE3\n4\tLINE4\n5\tLINE5"));
			const win = await readTool.execute({ file_path: five, offset: 2, limit: 2 }, ctx);
			const wnc = typeof win.content === "string" ? win.content : "";
			check("Read offset+limit window is exactly the numbered slice", wnc.startsWith("2\tLINE2\n3\tLINE3") && !wnc.includes("LINE1") && !wnc.includes("LINE4"));
		}
		{
			const r = await readTool.execute({ file_path: join(root, "nope.ts") }, ctx);
			check("Read on a missing file errors", Boolean(r.isError));
		}
		{
			const r = await readTool.execute({ file_path: root }, ctx);
			check("Read on a directory errors", Boolean(r.isError));
		}
		{
			const r = await readTool.execute({ file_path: "" }, ctx);
			check("Read with an empty path errors", Boolean(r.isError));
		}

		{
			// A file over the 256KB cap (read with no limit) returns RECOVERABLE
			// guidance, not a hard error, so the model paginates instead of giving up.
			const big = join(root, "big.txt");
			writeFileSync(big, "line\n".repeat(60000)); // > 256 KB
			const r = await readTool.execute({ file_path: big }, ctx);
			const c = typeof r.content === "string" ? r.content : "";
			check("Read over the size cap returns guidance as a NON-error (recoverable)", !r.isError && c.includes("offset and limit"));
			const r2 = await readTool.execute({ file_path: big, limit: 5 }, ctx);
			const c2 = typeof r2.content === "string" ? r2.content : "";
			check("Read with a limit bypasses the size cap and reads content", !r2.isError && c2.includes("line"));
		}

		// ── Read: image -> describe via the vision fallback ──────────────────────
		{
			// Force the no-key path so this stays hermetic (no network, no vision API).
			delete process.env.GEMINI_API_KEY;
			delete process.env.NVIDIA_API_KEY;
			const png = join(root, "pic.png");
			writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
			const r = await readTool.execute({ file_path: png }, ctx);
			const c = typeof r.content === "string" ? r.content : "";
			check("Read of an image no longer dead-ends on 'not yet supported'", !c.includes("not yet supported"));
			check("Read of an image routes through the vision fallback (graceful note without a key)", c.includes("vision unavailable") || c.includes("GEMINI_API_KEY"));

			// PDFs route through the same vision path (Gemini reads PDFs natively).
			const pdf = join(root, "doc.pdf");
			writeFileSync(pdf, "%PDF-1.4\n% fake but enough bytes to read\n");
			const rp = await readTool.execute({ file_path: pdf }, ctx);
			const cp = typeof rp.content === "string" ? rp.content : "";
			check("Read of a PDF no longer dead-ends on 'not yet supported'", !cp.includes("not yet supported"));
			check("Read of a PDF routes through the vision fallback (graceful note without a key)", cp.includes("vision unavailable") || cp.includes("GEMINI_API_KEY"));
		}
		// ── Read: a file's trailing newline is NOT a phantom extra line (cat -n) ──
		{
			const tn = join(root, "trail.txt");
			writeFileSync(tn, "apple\nbanana\ncherry\n"); // 3 lines + final newline
			const r = await readTool.execute({ file_path: tn }, ctx);
			const c = typeof r.content === "string" ? r.content : "";
			check("trailing-newline file numbers exactly its real lines (no empty line 4)", c.includes("3\tcherry") && !/\n4\t/.test(c));
			// A file with NO trailing newline keeps all its lines.
			const nn = join(root, "nonl.txt");
			writeFileSync(nn, "x\ny\nz");
			const r2 = await readTool.execute({ file_path: nn }, ctx);
			const c2 = typeof r2.content === "string" ? r2.content : "";
			check("file without a trailing newline keeps its last line", c2.includes("3\tz") && !/\n4\t/.test(c2));
			// A genuine empty line before the final newline survives.
			const mid = join(root, "mid.txt");
			writeFileSync(mid, "a\n\nb\n"); // a, (empty), b
			const r3 = await readTool.execute({ file_path: mid }, ctx);
			const c3 = typeof r3.content === "string" ? r3.content : "";
			check("an empty interior line is preserved (a / empty / b = 3 lines)", c3.includes("1\ta") && c3.includes("3\tb") && !/\n4\t/.test(c3));
		}
		// ── Read: Jupyter notebook (.ipynb) ──────────────────────────────────────
		{
			const nb = {
				cells: [
					{ cell_type: "markdown", source: ["# Title\n", "body text"] },
					{
						cell_type: "code",
						execution_count: 3,
						source: ["print('hi')\n", "x = 1"],
						outputs: [
							{ output_type: "stream", name: "stdout", text: ["hi\n"] },
							{ output_type: "execute_result", data: { "text/plain": ["42"] }, execution_count: 3 },
							{
								output_type: "error",
								ename: "ValueError",
								evalue: "bad",
								traceback: ["[31mValueError[0m: bad", "  at line 1"],
							},
							{ output_type: "display_data", data: { "image/png": "iVBORw0KGgo=" } },
						],
					},
				],
				nbformat: 4,
				nbformat_minor: 5,
				metadata: {},
			};
			const nbPath = join(root, "nb.ipynb");
			writeFileSync(nbPath, JSON.stringify(nb));
			const nbCtx = ctxFor(root);
			const r = await readTool.execute({ file_path: nbPath }, nbCtx);
			const c = typeof r.content === "string" ? r.content : "";
			check("Notebook read succeeds", !r.isError);
			check("Notebook header reports cell count", c.includes("2 cell(s)"));
			check("Notebook renders markdown cell + source", c.includes("<cell 0 (markdown)>") && c.includes("# Title"));
			check("Notebook renders code cell with exec count", c.includes("<cell 1 (code) [exec 3]>") && c.includes("print('hi')"));
			check("Notebook renders stdout stream output", c.includes("[stdout]") && c.includes("hi"));
			check("Notebook renders execute_result", c.includes("[result]") && c.includes("42"));
			check("Notebook renders error with ANSI stripped", c.includes("[error] ValueError: bad") && !c.includes("[31m"));
			check("Notebook notes non-text image output", c.includes("image/png"));
			check("Notebook read records read-before-edit state", nbCtx.readFileState.has(nbPath));
		}
		{
			const bad = join(root, "bad.ipynb");
			writeFileSync(bad, "{ this is not json ]");
			const r = await readTool.execute({ file_path: bad }, ctxFor(root));
			check("Invalid-JSON notebook errors", Boolean(r.isError));
		}
		{
			const noCells = join(root, "nocells.ipynb");
			writeFileSync(noCells, JSON.stringify({ nbformat: 4, metadata: {} }));
			const r = await readTool.execute({ file_path: noCells }, ctxFor(root));
			check("Notebook without a cells array errors", Boolean(r.isError));
		}

		// ── LS ─────────────────────────────────────────────────────────────────
		mkdirSync(join(root, "subdir"));
		writeFileSync(join(root, "visible.ts"), "x");
		{
			const r = await lsTool.execute({ path: root }, ctx);
			const c = typeof r.content === "string" ? r.content : "";
			check("LS lists directory entries", !r.isError && c.includes("visible.ts") && c.includes("subdir"));
		}
		{
			const r = await lsTool.execute({ path: root, ignore: ["*.ts"] }, ctx);
			const c = typeof r.content === "string" ? r.content : "";
			check("LS ignore pattern hides matching entries", !r.isError && !c.includes("visible.ts") && c.includes("subdir"));
		}
		{
			const r = await lsTool.execute({ path: join(root, "missing") }, ctx);
			check("LS on a missing path errors", Boolean(r.isError));
		}
		{
			const r = await lsTool.execute({ path: five }, ctx);
			check("LS on a file (not a directory) errors", Boolean(r.isError));
		}
		{
			const r = await lsTool.execute({ path: root, ignore: "*.ts" }, ctx);
			check("LS rejects a non-array ignore", Boolean(r.isError));
		}
		{
			const r = await lsTool.execute({ path: "   " }, ctx);
			check("LS with an empty path errors", Boolean(r.isError));
		}

		// ── LS: the ordering contract + the local glob-ignore engine ─────────────
		// The block above proved basic listing and a single "*.ts" ignore. The
		// documented ordering (dirs first, then files, both case-insensitive; dirs
		// get a trailing slash; dot-files included) and five of the six globToRegex
		// branches (?, [..], the [!..] negation, an unclosed [, and metachar
		// escaping) had zero coverage. A regression in any of them silently
		// mis-lists or mis-ignores files. Layouts and outputs were probe-captured.
		{
			const ord = join(root, "ord");
			mkdirSync(ord);
			mkdirSync(join(ord, "Zdir"));
			mkdirSync(join(ord, "adir"));
			writeFileSync(join(ord, "Beta.txt"), "x");
			writeFileSync(join(ord, "alpha.log"), "x");
			writeFileSync(join(ord, ".hidden"), "x");
			const r = await lsTool.execute({ path: ord }, ctx);
			check(
				"LS orders dirs-first + case-insensitive, trailing-slashes dirs, keeps hidden",
				r.content === "adir/\nZdir/\n.hidden\nalpha.log\nBeta.txt",
			);
		}
		{
			const gl = join(root, "gl");
			mkdirSync(gl);
			mkdirSync(join(gl, "keepdir"));
			for (const f of ["a.log", "axlog", "b.txt", "note.md", "a[b"]) {
				writeFileSync(join(gl, f), "x");
			}
			const list = async (ignore: string[]): Promise<string> => {
				const r = await lsTool.execute({ path: gl, ignore }, ctx);
				return typeof r.content === "string" ? r.content : "";
			};
			const has = (s: string, name: string): boolean => s.split("\n").includes(name);

			const q = await list(["?.log"]);
			check("LS glob ? matches a single char (a.log gone, axlog kept)", !has(q, "a.log") && has(q, "axlog"));

			const cls = await list(["[ab].log"]);
			check("LS glob [ab] char class removes a.log", !has(cls, "a.log") && has(cls, "b.txt"));

			// [!a] -> [^a]: only entries NOT starting with 'a' are ignored (case-sensitive).
			const neg = await list(["[!a]*"]);
			check("LS glob [!a] negated class keeps only a-prefixed entries", neg === "a.log\na[b\naxlog");

			// metachar '.' is escaped: literal "a.log" must NOT also match "axlog".
			const lit = await list(["a.log"]);
			check("LS literal pattern escapes the dot (a.log gone, axlog kept)", !has(lit, "a.log") && has(lit, "axlog"));

			const two = await list(["*.txt", "*.md"]);
			check("LS applies multiple ignore patterns as a union", !has(two, "b.txt") && !has(two, "note.md") && has(two, "a.log"));

			// an unclosed [ becomes a literal bracket, matching the real "a[b" entry.
			const unclosed = await list(["a[b"]);
			check("LS unclosed-bracket pattern matches literally", !has(unclosed, "a[b") && has(unclosed, "a.log"));
		}
		{
			const empty = join(root, "emptydir");
			mkdirSync(empty);
			const r = await lsTool.execute({ path: empty }, ctx);
			const c = typeof r.content === "string" ? r.content : "";
			check("LS on an empty directory reports it as empty", !r.isError && c.includes("(empty directory:"));
		}
		{
			// Distinct from the non-array case above: a non-string ELEMENT is rejected.
			const r = await lsTool.execute({ path: root, ignore: [123] }, ctx);
			check("LS rejects a non-string ignore entry", Boolean(r.isError));
		}

		// ── streaming path (>10 MB) binary guard ─────────────────────────────────
		// A file over FAST_PATH_MAX_SIZE (10 MB) read with a limit takes the streaming
		// path, which historically skipped the NUL binary guard that the fast path
		// applies, so a huge binary leaked raw bytes as "text". Both cases below need
		// a real >10 MB file to exercise that path.
		{
			const bigBin = join(root, "big.bin");
			const binChunk = Buffer.from("AAAA\x00BBBB\n"); // has NUL + newline
			const binReps = Math.ceil((10 * 1024 * 1024 + 4096) / binChunk.length);
			writeFileSync(bigBin, Buffer.from(binChunk.toString("binary").repeat(binReps), "binary"));
			const r = await readTool.execute({ file_path: bigBin, limit: 3 }, ctx);
			const c = typeof r.content === "string" ? r.content : "";
			check(
				"Read rejects a >10MB binary file on the streaming path",
				Boolean(r.isError) && c.includes("Cannot read binary file"),
			);
		}
		{
			// Regression guard: a >10 MB TEXT file must still read fine on the same path.
			const bigTxt = join(root, "big.txt");
			const txtLine = "the quick brown fox jumps over\n";
			const txtReps = Math.ceil((10 * 1024 * 1024 + 4096) / txtLine.length);
			writeFileSync(bigTxt, txtLine.repeat(txtReps));
			const r = await readTool.execute({ file_path: bigTxt, limit: 3 }, ctx);
			const c = typeof r.content === "string" ? r.content : "";
			check(
				"Read still reads a >10MB text file on the streaming path",
				!r.isError && c.includes("the quick brown fox"),
			);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
	console.error(`\nsmoke-read-tools: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
