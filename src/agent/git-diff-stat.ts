import { execFile } from "node:child_process";
import { isGitDirectorySync } from "../utils/git-detect.ts";

export interface GitDiffTotals { files: number; added: number; removed: number }

function parseGitDiffStat(stat: string): GitDiffTotals {
	const lines = stat.split("\n").map(line => line.trim()).filter(Boolean);
	if (lines.length === 0) return { files: 0, added: 0, removed: 0 };
	const summary = lines[lines.length - 1]!;
	return {
		files: Number(summary.match(/(\d+)\s+file/)?.[1] ?? 0),
		added: Number(summary.match(/(\d+)\s+insertion/)?.[1] ?? 0),
		removed: Number(summary.match(/(\d+)\s+deletion/)?.[1] ?? 0),
	};
}

function execGit(cwd: string, args: string[]): Promise<string | null> {
	return new Promise(resolve => {
		execFile("git", args, { cwd, encoding: "utf8", timeout: 5000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
			(error, stdout) => resolve(error ? null : stdout));
	});
}

const MAX_UNTRACKED_FILES_SCANNED = 500;
const MAX_UNTRACKED_FILE_BYTES = 2 * 1024 * 1024;

async function untrackedTotals(cwd: string): Promise<{ files: number; added: number } | null> {
	const listing = await execGit(cwd, ["ls-files", "--others", "--exclude-standard"]);
	if (listing === null) return null;
	const paths = listing.split("\n").map(path => path.trim()).filter(Boolean).slice(0, MAX_UNTRACKED_FILES_SCANNED);
	const { statSync, readFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	let added = 0;
	for (const path of paths) {
		try {
			const full = join(cwd, path);
			if (statSync(full).size > MAX_UNTRACKED_FILE_BYTES) continue;
			const content = readFileSync(full, "utf8");
			if (content.includes("\0") || content.length === 0) continue;
			added += content.split("\n").length - (content.endsWith("\n") ? 1 : 0);
		} catch { /* best effort snapshot */ }
	}
	return { files: paths.length, added };
}

export async function readGitDiffStat(cwd: string): Promise<string | null> {
	if (!isGitDirectorySync(cwd)) return null;
	const trackedStat = await execGit(cwd, ["diff", "--stat"]);
	if (trackedStat === null) return null;
	const untracked = await untrackedTotals(cwd);
	if (!untracked || untracked.files === 0) return trackedStat;
	const tracked = parseGitDiffStat(trackedStat);
	const files = tracked.files + untracked.files;
	const added = tracked.added + untracked.added;
	const removed = tracked.removed;
	const summary = ` ${files} file${files === 1 ? "" : "s"} changed, ${added} insertion${added === 1 ? "" : "s"}(+), ${removed} deletion${removed === 1 ? "" : "s"}(-)`;
	return `${trackedStat}\n${summary}`;
}

export async function gitDiffStatDelta(cwd: string, baseline: string): Promise<GitDiffTotals> {
	const current = await readGitDiffStat(cwd);
	if (current === null) return { files: 0, added: 0, removed: 0 };
	const before = parseGitDiffStat(baseline);
	const after = parseGitDiffStat(current);
	return { files: after.files - before.files, added: after.added - before.added, removed: after.removed - before.removed };
}
