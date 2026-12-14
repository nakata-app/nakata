import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	realpathSync,
	statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { withDirLock } from "../utils/dir-lock.ts";
import { resolveNakataStateDir } from "../utils/nakata-state-dir.ts";
import { assertNoSymlinkAncestors } from "../utils/private-path.ts";
import { forbiddenKey, safePath, safeText } from "./bridge-validation.ts";

const GIT_TIMEOUT_MS = 30_000;
const MAX_PEER_ID_CHARS = 64;
const MAX_PEER_NAME_CHARS = 80;
const WORKTREE_CREATE_LOCK_TIMEOUT_MS = 60_000;
const SAFE_PEER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export type PeerIsolationMode = "worktree" | "shared";

export interface PeerWorkspace {
	peerId: string;
	actor: string;
	isolation: PeerIsolationMode;
	baseRoot: string;
	cwd: string;
	branch: string | null;
	baseSha: string | null;
	reused: boolean;
}

export interface PreparePeerWorkspaceOptions {
	root: string;
	peerId?: string;
	peerName?: string;
	isolation?: "auto" | PeerIsolationMode;
	worktreeHome?: string;
}

interface GitResult {
	ok: boolean;
	stdout: string;
	stderr: string;
}

function runGit(cwd: string, args: string[]): GitResult {
	try {
		const stdout = execFileSync("git", args, {
			cwd,
			timeout: GIT_TIMEOUT_MS,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		return { ok: true, stdout: stdout.trim(), stderr: "" };
	} catch (error) {
		const err = error as { stdout?: string | Buffer; stderr?: string | Buffer };
		return {
			ok: false,
			stdout: String(err.stdout ?? "").trim(),
			stderr: String(err.stderr ?? "").trim(),
		};
	}
}

function canonicalDirectory(path: string): string {
	if (!safePath(path)) throw new Error("invalid workspace path");
	assertNoSymlinkAncestors(path, "peer workspace");
	const real = realpathSync(resolve(path));
	if (!statSync(real).isDirectory()) throw new Error(`not a directory: ${path}`);
	return real;
}

function normalizePeerId(value?: string): string {
	if (value !== undefined && !safeText(value)) throw new Error("invalid SVELKA_PEER_ID");
	const candidate = value?.trim() || randomUUID().slice(0, 8);
	if (
		candidate.length > MAX_PEER_ID_CHARS ||
		!SAFE_PEER_ID.test(candidate) ||
		candidate.startsWith("-") || forbiddenKey(candidate)
	) {
		throw new Error("invalid SVELKA_PEER_ID");
	}
	return candidate;
}

function normalizePeerName(value: string | undefined, peerId: string): string {
	const trimmed = value?.replace(/[\r\n\0]+/g, " ").replace(/\s+/g, " ").trim();
	if (trimmed && trimmed.length <= MAX_PEER_NAME_CHARS) {
		return `ChatGPT Peer ${trimmed}`;
	}
	return `ChatGPT Peer ${peerId.slice(0, 8)}`;
}

function branchSlug(peerId: string): string {
	return `svelka-peer/${peerId.replace(/[^A-Za-z0-9._-]/g, "-")}`;
}

function worktreePath(
	baseRoot: string,
	peerId: string,
	worktreeHome?: string,
): string {
	const rootKey = createHash("sha256").update(baseRoot).digest("hex").slice(0, 10);
	const repoKey = `${basename(baseRoot).replace(/[^A-Za-z0-9._-]/g, "-")}-${rootKey}`;
	const selected = worktreeHome ?? join(resolveNakataStateDir(homedir()), "peer-worktrees");
	if (!safePath(selected)) throw new Error("invalid worktree home");
	const home = resolve(selected);
	return join(home, repoKey, peerId);
}

function branchExists(baseRoot: string, branch: string): boolean {
	return runGit(baseRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).ok;
}

function canonicalExistingPath(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

function worktreeRecords(baseRoot: string): Array<{ path: string; branch: string | null }> {
	const result = runGit(baseRoot, ["worktree", "list", "--porcelain"]);
	if (!result.ok) return [];
	const records: Array<{ path: string; branch: string | null }> = [];
	let current: { path?: string; branch?: string | null } = {};
	const flush = (): void => {
		if (current.path) {
			records.push({ path: canonicalExistingPath(current.path), branch: current.branch ?? null });
		}
		current = {};
	};
	for (const line of result.stdout.split("\n")) {
		if (!line.trim()) {
			flush();
			continue;
		}
		if (line.startsWith("worktree ")) current.path = line.slice("worktree ".length);
		else if (line.startsWith("branch refs/heads/")) {
			current.branch = line.slice("branch refs/heads/".length);
		} else if (line === "detached") current.branch = null;
	}
	flush();
	return records;
}

function assertWorktreePathSafe(path: string): void {
	assertNoSymlinkAncestors(path, "peer worktree");
	if (existsSync(path) && lstatSync(path).isSymbolicLink()) {
		throw new Error(`peer worktree refuses symlink: ${path}`);
	}
}

function addWorktree(
	baseRoot: string,
	path: string,
	branch: string,
	baseSha: string,
): void {
	const exists = branchExists(baseRoot, branch);
	const args = exists
		? ["worktree", "add", "--", path, branch]
		: ["worktree", "add", "-b", branch, "--", path, baseSha];
	const result = runGit(baseRoot, args);
	if (!result.ok) {
		throw new Error(
			`git worktree add failed: ${result.stderr || result.stdout || "unknown error"}`,
		);
	}
}

export function preparePeerWorkspace(
	options: PreparePeerWorkspaceOptions,
): PeerWorkspace {
	const root = canonicalDirectory(options.root);
	const peerId = normalizePeerId(options.peerId);
	const actor = normalizePeerName(options.peerName, peerId);
	const isolation = options.isolation ?? "auto";
	const repo = runGit(root, ["rev-parse", "--show-toplevel"]);
	if (!repo.ok) {
		if (isolation === "worktree") {
			throw new Error("SVELKA_PEER_ISOLATION=worktree requires a git repository");
		}
		return {
			peerId,
			actor,
			isolation: "shared",
			baseRoot: root,
			cwd: root,
			branch: null,
			baseSha: null,
			reused: true,
		};
	}
	const baseRoot = canonicalDirectory(repo.stdout);
	if (isolation === "shared") {
		throw new Error(
			"shared peer mode is disabled for git repositories; use an isolated worktree",
		);
	}

	const baseShaResult = runGit(root, ["rev-parse", "HEAD"]);
	if (!baseShaResult.ok || !/^[0-9a-f]{40,64}$/i.test(baseShaResult.stdout)) {
		throw new Error("unable to resolve peer worktree base HEAD");
	}
	const baseSha = baseShaResult.stdout;
	const branch = branchSlug(peerId);
	const path = worktreePath(baseRoot, peerId, options.worktreeHome);
	assertWorktreePathSafe(path);
	mkdirSync(resolve(path, ".."), {
		recursive: true,
		mode: 0o700,
	});
	assertWorktreePathSafe(path);

	const worktreeParent = resolve(path, "..");
	const parentStat = lstatSync(worktreeParent);
	if (!parentStat.isDirectory() || (parentStat.mode & 0o077) !== 0 || (process.getuid && parentStat.uid !== process.getuid())) throw new Error("peer worktree parent must be private");
	return withDirLock(
		join(worktreeParent, ".create.lock"),
		() => {
			assertWorktreePathSafe(path);
			const registered = worktreeRecords(baseRoot).find(
				(record) =>
					canonicalExistingPath(record.path) === canonicalExistingPath(path),
			);
			if (registered) {
				if (registered.branch !== branch) {
					throw new Error(
						`peer worktree path is already registered to ${registered.branch ?? "detached HEAD"}`,
					);
				}
				return {
					peerId,
					actor,
					isolation: "worktree" as const,
					baseRoot,
					cwd: canonicalDirectory(path),
					branch,
					baseSha,
					reused: true,
				};
			}
			if (existsSync(path)) {
				throw new Error(
					`peer worktree path already exists but is not registered: ${path}`,
				);
			}
			addWorktree(baseRoot, path, branch, baseSha);
			return {
				peerId,
				actor,
				isolation: "worktree" as const,
				baseRoot,
				cwd: canonicalDirectory(path),
				branch,
				baseSha,
				reused: false,
			};
		},
		WORKTREE_CREATE_LOCK_TIMEOUT_MS,
	);
}

export function peerWorkspaceSummary(workspace: PeerWorkspace): string {
	const repo = basename(workspace.baseRoot);
	if (workspace.isolation === "shared") {
		return `${workspace.actor} · shared workspace · ${repo}`;
	}
	return `${workspace.actor} · isolated worktree · ${workspace.branch} · ${workspace.baseSha?.slice(0, 8) ?? "unknown"}`;
}
