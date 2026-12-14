// Instruction Compiler — execution / attempt tracking + revert safety (§40, §41).
//
// Wraps each coding run with a lightweight git snapshot so the system can later
// reason about what an attempt changed and revert ONLY agent-owned edits without
// destroying unrelated user work (§16). Uses runSafe (git-shared) so a missing
// git binary or a non-repo cwd degrades to "unknown" rather than throwing.

import { runSafe } from "../commands/builtin/git-shared.ts";
import type { Attempt, AttemptResult, TaskState, VerificationState } from "./types.ts";
import { newId } from "./state.ts";

/** A point-in-time view of the working tree, captured before/after a run. */
export interface RepoSnapshot {
	head: string | null;
	/** Files with uncommitted changes at snapshot time (porcelain paths). */
	dirtyFiles: string[];
	captured: boolean;
}

function gitHead(cwd: string): string | null {
	const r = runSafe(["git", "rev-parse", "HEAD"], cwd);
	if (r.exitCode !== 0) return null;
	const h = r.stdout.trim();
	return /^[0-9a-f]{7,40}$/.test(h) ? h : null;
}

function dirtyFiles(cwd: string): string[] {
	const r = runSafe(["git", "status", "--porcelain"], cwd);
	if (r.exitCode !== 0) return [];
	return r.stdout
		.split("\n")
		.map((l) => l.slice(3).trim())
		.filter((l) => l.length > 0);
}

/** Capture the working tree before a coding run. */
export function snapshotBefore(cwd: string): RepoSnapshot {
	const head = gitHead(cwd);
	if (head === null) return { head: null, dirtyFiles: [], captured: false };
	return { head, dirtyFiles: dirtyFiles(cwd), captured: true };
}

/** Diff two snapshots into the set of files the agent run touched.
 *  Files dirty AFTER but not BEFORE are agent-owned new changes; files dirty in
 *  BOTH may contain pre-existing user edits and are flagged as mixed so a revert
 *  never blindly restores the whole file (§41). */
export function diffSnapshots(before: RepoSnapshot, after: RepoSnapshot): {
	agentOwned: string[];
	mixed: string[];
} {
	if (!before.captured || !after.captured) return { agentOwned: after.dirtyFiles, mixed: [] };
	const beforeSet = new Set(before.dirtyFiles);
	const agentOwned: string[] = [];
	const mixed: string[] = [];
	for (const f of after.dirtyFiles) {
		if (beforeSet.has(f)) mixed.push(f);
		else agentOwned.push(f);
	}
	return { agentOwned, mixed };
}

export interface RecordAttemptInput {
	state: TaskState;
	goal: string;
	approach: string;
	before: RepoSnapshot;
	after: RepoSnapshot;
	result: AttemptResult;
	verification?: VerificationState;
}

/** Append an attempt to the task state (§11), stamping git provenance for later
 *  targeted revert (§40). Returns the new attempt and the mutated files-touched
 *  set on the state; the caller persists the state. */
export function recordAttempt(input: RecordAttemptInput): { state: TaskState; attempt: Attempt } {
	const { agentOwned, mixed } = diffSnapshots(input.before, input.after);
	const filesChanged = [...agentOwned, ...mixed];
	const attempt: Attempt = {
		attemptId: newId("attempt"),
		stateVersion: input.state.version,
		goal: input.goal,
		approach: input.approach,
		filesChanged,
		result: input.result,
		verification: input.verification,
		baseRef: input.before.head ?? undefined,
		createdAt: new Date().toISOString(),
	};
	const filesTouched = Array.from(new Set([...input.state.filesTouched, ...filesChanged]));
	const state: TaskState = {
		...input.state,
		attempts: [...input.state.attempts, attempt],
		filesTouched,
	};
	// A failed/reverted attempt seeds concise failed-approach memory (§12) so the
	// next iteration does not repeat it.
	if (input.result === "FAILED" || input.result === "REVERTED") {
		state.failedApproaches = [
			...state.failedApproaches,
			{
				id: newId("fa"),
				value: `${input.approach} — did not resolve the issue`,
				source: "system",
				createdAt: attempt.createdAt,
				sinceVersion: state.version,
				confidence: 0.8,
			},
		];
	}
	return { state, attempt };
}

/** Resolve a revert target reference to the concrete files to reverse, honoring
 *  revert safety (§15, §16, §41): only agent-owned files from the attempt are
 *  returned for full reversal; mixed files are flagged for patch-level handling
 *  so unrelated user edits are never destroyed. */
export function resolveRevert(
	state: TaskState,
	resolvedId?: string,
): { attempt: Attempt | null; safeToRestore: string[]; needsPatchLevel: string[] } {
	const idx = resolvedId
		? state.attempts.findIndex((a) => a.attemptId === resolvedId)
		: (() => {
				for (let i = state.attempts.length - 1; i >= 0; i--) if (!state.attempts[i]!.reverted) return i;
				return -1;
			})();
	const attempt = idx >= 0 ? state.attempts[idx]! : null;
	if (!attempt) return { attempt: null, safeToRestore: [], needsPatchLevel: [] };
	// A file that was ALSO touched by an EARLIER attempt (by position, so equal
	// timestamps do not collapse the ordering) may carry pre-existing edits and
	// cannot be safely whole-file restored (§41).
	const earlier = new Set(
		state.attempts.slice(0, idx).flatMap((a) => a.filesChanged),
	);
	const safeToRestore: string[] = [];
	const needsPatchLevel: string[] = [];
	for (const f of attempt.filesChanged) {
		if (earlier.has(f)) needsPatchLevel.push(f);
		else safeToRestore.push(f);
	}
	return { attempt, safeToRestore, needsPatchLevel };
}
