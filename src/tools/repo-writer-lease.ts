import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { isReadOnlyBashCommand } from "../permission/shell-classifier.ts";
import { withDirLock } from "../utils/dir-lock.ts";
import { isGitDirectorySync } from "../utils/git-detect.ts";
import type { ToolContext } from "./types.ts";

const FILE_MUTATORS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const PROCESS_TOKEN = randomBytes(16).toString("hex");
const OWNED = new Set<string>();
let exitHookInstalled = false;

interface LeaseOwner {
	pid: number;
	token: string;
	sessionId?: string;
	acquiredAt: string;
	heartbeatAt: string;
}

interface RepoIdentity {
	root: string;
	commonDir: string;
	primary: boolean;
}

const REPO_IDENTITY_CACHE_TTL_MS = 5_000;
const repoIdentityCache = new Map<string, { value: RepoIdentity | null; expiresAt: number }>();

function git(cwd: string, args: string[]): string | null {
	try {
		return execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			timeout: 2_000,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
	} catch {
		return null;
	}
}

function absoluteGitPath(cwd: string, value: string): string {
	const path = isAbsolute(value) ? value : resolve(cwd, value);
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

function repoIdentity(cwd: string): RepoIdentity | null {
	const now = Date.now();
	const cached = repoIdentityCache.get(cwd);
	if (cached && cached.expiresAt > now) return cached.value;

	if (!isGitDirectorySync(cwd)) {
		if (repoIdentityCache.size > 64) repoIdentityCache.clear();
		repoIdentityCache.set(cwd, { value: null, expiresAt: now + REPO_IDENTITY_CACHE_TTL_MS });
		return null;
	}

	// Fetch all 3 paths in a single bounded git rev-parse call instead of 3 separate spawns.
	const raw = git(cwd, ["rev-parse", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"]);
	let result: RepoIdentity | null = null;
	if (raw) {
		const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
		if (lines.length >= 3) {
			const [root, gitDir, commonRaw] = lines;
			const commonDir = absoluteGitPath(cwd, commonRaw!);
			const absoluteGitDir = absoluteGitPath(cwd, gitDir!);
			result = {
				root: absoluteGitPath(cwd, root!),
				commonDir,
				primary: absoluteGitDir === commonDir,
			};
		}
	}
	if (repoIdentityCache.size > 64) repoIdentityCache.clear();
	repoIdentityCache.set(cwd, { value: result, expiresAt: now + REPO_IDENTITY_CACHE_TTL_MS });
	return result;
}

function leaseDir(commonDir: string): string {
	return join(commonDir, ".nakata-writer-lease");
}

function ownerPath(dir: string): string {
	return join(dir, "owner.json");
}

function readOwner(dir: string): LeaseOwner | null {
	try {
		const parsed = JSON.parse(readFileSync(ownerPath(dir), "utf8")) as Partial<LeaseOwner>;
		if (
			typeof parsed.pid !== "number" ||
			!Number.isInteger(parsed.pid) ||
			parsed.pid <= 0 ||
			typeof parsed.token !== "string" ||
			!parsed.token
		) return null;
		return {
			pid: parsed.pid,
			token: parsed.token,
			sessionId: typeof parsed.sessionId === "string" ? parsed.sessionId : undefined,
			acquiredAt: typeof parsed.acquiredAt === "string" ? parsed.acquiredAt : "",
			heartbeatAt: typeof parsed.heartbeatAt === "string" ? parsed.heartbeatAt : "",
		};
	} catch {
		return null;
	}
}

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function writeOwner(dir: string, owner: LeaseOwner): void {
	writeFileSync(ownerPath(dir), JSON.stringify(owner, null, 2) + "\n", {
		mode: 0o600,
	});
}

function cleanupOwnedLeases(): void {
	for (const dir of OWNED) {
		try {
			if (readOwner(dir)?.token === PROCESS_TOKEN) rmSync(dir, { recursive: true, force: true });
		} catch {
			// Stale-owner recovery handles abnormal teardown.
		}
	}
	OWNED.clear();
}

function installExitCleanup(): void {
	if (exitHookInstalled) return;
	exitHookInstalled = true;
	process.once("exit", cleanupOwnedLeases);
}

function needsLease(toolName: string, input: Record<string, unknown>): boolean {
	if (FILE_MUTATORS.has(toolName)) return true;
	if (toolName !== "Bash") return false;
	const command = typeof input.command === "string" ? input.command.trim() : "";
	if (!command) return false;
	return !isReadOnlyBashCommand(command);
}

function acquirePrimaryLease(
	repo: RepoIdentity,
	ctx: ToolContext,
): string | null {
	const dir = leaseDir(repo.commonDir);
	return withDirLock(
		dir + ".acquire",
		() => {
			if (existsSync(dir) && lstatSync(dir).isSymbolicLink()) {
				return `Repository writer lease refused: symlink lock at ${dir}`;
			}
			const current = readOwner(dir);
			if (current) {
				if (current.token === PROCESS_TOKEN) {
					writeOwner(dir, { ...current, heartbeatAt: new Date().toISOString() });
					ctx.env.NAKATA_REPO_WRITER_TOKEN = current.token;
					return null;
				}
				if (processAlive(current.pid)) {
					const who = current.sessionId ? ` session ${current.sessionId}` : "";
					return (
						`Canonical checkout is owned by another writer (pid ${current.pid}${who}). ` +
						"Use an isolated worktree instead of editing the integration checkout."
					);
				}
				rmSync(dir, { recursive: true, force: true });
			} else if (existsSync(dir)) {
				return `Canonical checkout writer lease is unreadable: ${dir}. Refusing mutation until an operator inspects it.`;
			}

			mkdirSync(dir, { mode: 0o700 });
			const now = new Date().toISOString();
			writeOwner(dir, {
				pid: process.pid,
				token: PROCESS_TOKEN,
				sessionId: ctx.taskSessionId,
				acquiredAt: now,
				heartbeatAt: now,
			});
			OWNED.add(dir);
			installExitCleanup();
			ctx.env.NAKATA_REPO_WRITER_TOKEN = PROCESS_TOKEN;
			return null;
		},
		5_000,
	);
}

/**
 * Enforces single-writer ownership only on the primary checkout of a git repo.
 * Linked worktrees are intentionally independent and bypass this lease.
 *
 * Returns a user-facing error string when mutation must be refused.
 */
export function guardRepoWriterLease(
	toolName: string,
	input: Record<string, unknown>,
	ctx: ToolContext,
): string | null {
	if (!needsLease(toolName, input)) return null;
	const repo = repoIdentity(ctx.cwd);
	if (!repo || !repo.primary) return null;
	return acquirePrimaryLease(repo, ctx);
}

/** Test/operator seam: release only a lease owned by this process. */
export function releaseRepoWriterLease(cwd: string): void {
	const repo = repoIdentity(cwd);
	if (!repo) return;
	const dir = leaseDir(repo.commonDir);
	if (readOwner(dir)?.token === PROCESS_TOKEN) {
		rmSync(dir, { recursive: true, force: true });
		OWNED.delete(dir);
	}
}
