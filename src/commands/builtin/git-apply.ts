// Per-hunk diff parsing + selective apply for `/diff accept`.
//
// Parses `git diff` unified output into structured hunks (file, old/new line
// ranges, context/added/removed lines), then applies a chosen subset of hunks
// to the working tree using `git apply --cached=false` semantics. The apply is
// done with `git apply` itself (robust to line-drift and 3-way) rather than a
// hand-rolled patch engine: we reconstruct a minimal patch containing only the
// selected hunks and let git resolve offsets.

import { spawnSync } from "node:child_process";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface DiffHunk {
	/** Index in the original diff's hunk list (0-based). */
	index: number;
	/** Absolute or repo-relative target path (`b/...` tail). */
	path: string;
	/** Raw hunk header line, e.g. `@@ -12,4 +12,6 @@`. */
	header: string;
	/** All lines of the hunk including the header (verbatim, no trailing newline per line). */
	lines: string[];
	/** New-file start line from the `+` range. */
	newStart: number;
	/** Preview: leading context/added lines, for the accept prompt. */
	preview: string;
}

export interface ParseResult {
	hunks: DiffHunk[];
	/** Files touched (deduped, b/ tail). */
	files: string[];
	/** Raw original diff, for reference. */
	raw: string;
}

/**
 * Parse unified `git diff` output into per-file hunks. A single file section
 * runs from a `diff --git` line to the next; hunks start with `@@`. Lines
 * before any `@@` (the `index`/`---`/`+++` block) belong to no hunk.
 */
export function parseUnifiedDiff(raw: string): ParseResult {
	const hunks: DiffHunk[] = [];
	const files: string[] = [];
	let currentPath = "";

	const lines = raw.split("\n");
	let i = 0;
	while (i < lines.length) {
		const line = lines[i]!;
		if (line.startsWith("diff --git ")) {
			// `diff --git a/x b/y` → path is b/y (the post-image).
			const m = / b\/(.+?)(?:\s+new file|$)/.exec(line);
			currentPath = m?.[1] ?? "";
			if (currentPath && !files.includes(currentPath)) files.push(currentPath);
			i++;
			continue;
		}
		if (line.startsWith("@@ ") && currentPath) {
			// Collect the whole hunk: header + following lines until the next
			// `@@` or `diff --git`.
			const hunkLines: string[] = [line];
			let j = i + 1;
			while (
				j < lines.length &&
				!lines[j]!.startsWith("@@ ") &&
				!lines[j]!.startsWith("diff --git ")
			) {
				hunkLines.push(lines[j]!);
				j++;
			}
			const newStart = parseNewStart(line);
			hunks.push({
				index: hunks.length,
				path: currentPath,
				header: line,
				lines: hunkLines,
				newStart,
				preview: buildPreview(hunkLines),
			});
			i = j;
			continue;
		}
		i++;
	}
	return { hunks, files, raw };
}

/** Parse the `+` start line number from a unified hunk header. */
function parseNewStart(header: string): number {
	const m = /\+(\d+)/.exec(header);
	return m ? Number(m[1]) : 0;
}

/** Build a short preview of a hunk for the accept/reject prompt. */
function buildPreview(hunkLines: string[]): string {
	const body = hunkLines
		.filter((l) => /^[ +-]/.test(l) && !l.startsWith("@@"))
		.slice(0, 8);
	return body.join("\n").slice(0, 500);
}

/**
 * Apply only the given hunks to the working tree. Builds a minimal unified
 * patch from the selected hunks and pipes it to `git apply`. Returns {ok,
 * output} where output is git's stderr/stdout on failure.
 */
export function applyHunks(
	cwd: string,
	original: string,
	selectedIndexes: number[],
): { ok: boolean; output: string } {
	const parsed = parseUnifiedDiff(original);
	const want = new Set(selectedIndexes);
	const chosen = parsed.hunks.filter((h) => want.has(h.index));
	if (chosen.length === 0) {
		return { ok: false, output: "No hunks selected." };
	}

	// Group chosen hunks by file so we can emit one `diff --git` header per file.
	const byFile = new Map<string, DiffHunk[]>();
	for (const h of chosen) {
		if (!byFile.has(h.path)) byFile.set(h.path, []);
		byFile.get(h.path)!.push(h);
	}

	// Reconstruct a patch: for each file, header block + selected hunks. We
	// rebuild the file header from the original diff so git apply sees a valid
	// preamble (index lines optional). To be safe we reuse the original diff's
	// `diff --git` + `---`/`+++` block for each touched file.
	const patchLines: string[] = [];
	const origLines = original.split("\n");
	for (let i = 0; i < origLines.length; i++) {
		const l = origLines[i]!;
		if (l.startsWith("diff --git ")) {
			const m = / b\/(.+?)(?:\s+new file|$)/.exec(l);
			const p = m?.[1] ?? "";
			if (!byFile.has(p)) {
				// Skip this whole file section in the output patch.
				let j = i + 1;
				while (
					j < origLines.length &&
					!origLines[j]!.startsWith("diff --git ") &&
					!origLines[j]!.startsWith("@@ ")
				) {
					j++;
				}
				i = j - 1;
				continue;
			}
			// Emit the file's full header block (up to first @@) then its hunks.
			patchLines.push(l);
			let j = i + 1;
			while (
				j < origLines.length &&
				!origLines[j]!.startsWith("@@ ") &&
				!origLines[j]!.startsWith("diff --git ")
			) {
				patchLines.push(origLines[j]!);
				j++;
			}
			const fileHunks = byFile.get(p)!;
			for (const h of fileHunks) patchLines.push(...h.lines);
			// Move i past the hunks we just emitted for this file (they're in
			// `chosen`); the original iteration will skip other hunks of this
			// file as non-matching diff --git/@@ boundaries naturally.
			i = j - 1;
		}
	}

	const patch = patchLines.join("\n") + "\n";
	return runGitApply(cwd, patch);
}

/** Pipe the reconstructed patch to `git apply`. */
function runGitApply(
	cwd: string,
	patch: string,
): { ok: boolean; output: string } {
	try {
		const dir = mkdtempSync(join(tmpdir(), "svelka-apply-"));
		const p = join(dir, "patch.diff");
		writeFileSync(p, patch, "utf8");
		const run = (extra: string[]): { status: number | null; out: string } => {
			const r = spawnSync(
				"git",
				["apply", "--verbose", "--whitespace=nowarn", ...extra, p],
				{
					cwd,
					encoding: "utf8",
					timeout: 15_000,
					maxBuffer: 5 * 1024 * 1024,
				},
			);
			const out = ((r.stdout as string) ?? "") + ((r.stderr as string) ?? "");
			return { status: r.status, out };
		};
		// Plain apply first (fast, no index needed). If offsets drifted because a
		// selected hunk landed at a different position than the original diff, git
		// often can't place it from context alone — retry with --3way so git
		// merges against the blob at HEAD. This keeps /diff accept usable after
		// partial/manual edits moved lines. (No --3way fallback when the file is
		// newly added and has no HEAD blob; git reports that cleanly.)
		let res = run([]);
		if (res.status !== 0) {
			const retry = run(["--3way"]);
			if (retry.status === 0) res = retry;
		}
		rmSync(dir, { recursive: true, force: true });
		return { ok: res.status === 0, output: res.out.trim() || "(applied cleanly)" };
	} catch (err) {
		return { ok: false, output: `apply failed: ${String(err)}` };
	}
}
