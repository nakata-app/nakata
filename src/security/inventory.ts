import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { type Dirent, constants as fsConstants } from "node:fs";
import { type FileHandle, lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { CoverageExclusion } from "./contract.ts";
import type { SourceTarget } from "./source.ts";

const execFileAsync = promisify(execFile);
const MAX_FILE_BYTES = 256 * 1024;
const MAX_WALK_DIRS = 20_000;
const MAX_WALK_FILES = 10_000;
const GIT_TIMEOUT_MS = 30_000;
const GIT_SAFE_PREFIX = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];
const STRIPPED_GIT_ENV_VARS = new Set([
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_COMMON_DIR",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_CONFIG",
	"GIT_CONFIG_PARAMETERS",
	"GIT_CONFIG_COUNT",
	"GIT_CONFIG_GLOBAL",
	"GIT_CONFIG_SYSTEM",
	"GIT_CONFIG_NOSYSTEM",
	"GIT_EXEC_PATH",
	"GIT_EXTERNAL_DIFF",
	"GIT_SSH",
	"GIT_SSH_COMMAND",
	"GIT_TEMPLATE_DIR",
	"GIT_ASKPASS",
	"GIT_PROXY_COMMAND",
	"GIT_DIFF_OPTS",
]);
const SKIP_DIRS = new Set([
	".git", ".svelka", "node_modules", "dist", "build", "out", "coverage",
	".next", ".venv", "venv", "__pycache__", "target", "vendor", ".cache",
]);

export function isSafeInventoryPath(relPath: string): boolean {
	if (typeof relPath !== "string" || relPath.length === 0) return false;
	if (/[\0\r\n]/.test(relPath)) return false;
	const normalized = relPath.replace(/\\/g, "/");
	if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) return false;
	const segments = normalized.split("/");
	for (const segment of segments) {
		if (segment === "" || segment === "." || segment === "..") return false;
	}
	return true;
}

export function safeGitEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(baseEnv)) {
		if (value === undefined) continue;
		const upper = key.toUpperCase();
		if (STRIPPED_GIT_ENV_VARS.has(upper) || /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(upper)) {
			continue;
		}
		env[key] = value;
	}
	env.GIT_TERMINAL_PROMPT = "0";
	return env;
}

export interface InventoryFile {
	path: string;
	content: string;
	sha256: string;
}

export interface SecurityInventory {
	files: InventoryFile[];
	exclusions: CoverageExclusion[];
	target: {
		kind: "git_revision" | "git_worktree" | "git_diff" | "directory_snapshot";
		targetId: string;
		revision?: string;
		baseRevision?: string;
		headRevision?: string;
		snapshotDigest: string;
	};
	displayName: string;
	includePaths: string[];
	mode: "repository" | "working_tree" | "diff" | "deep_repository";
}

export async function buildSecurityInventory(
	projectDir: string,
	target: SourceTarget,
	deep: boolean,
	outputDir?: string,
): Promise<SecurityInventory> {
	const root = await realpath(projectDir);
	const git = await isGitRepository(root);
	const resolvedTarget = git ? await resolveGitTarget(root, target) : target;
	const outputResolved = outputDir ? await resolveOutputPath(outputDir) : "";
	const outputRelative = outputResolved
		? relative(root, outputResolved).replace(/\\/g, "/").replace(/\/+$/, "")
		: "";
	const exclusions: CoverageExclusion[] = [];
	const paths = git
		? await gitPaths(root, resolvedTarget)
		: await directoryPaths(root, outputRelative);
	const uniquePaths = [...new Set(paths)].sort();
	const files: InventoryFile[] = [];
	for (const path of uniquePaths) {
		if (!isSafeInventoryPath(path)) continue;
		if (
			outputRelative &&
			!outputRelative.startsWith("..") &&
			(path === outputRelative || path.startsWith(`${outputRelative}/`))
		) {
			continue;
		}
		const loaded = await loadInventoryFile(root, path, resolvedTarget, git);
		if ("reason" in loaded) {
			exclusions.push({ path, reason: loaded.reason });
		} else {
			files.push(loaded);
		}
	}

	const revision = git ? await gitText(root, ["rev-parse", "HEAD"]) : null;
	const targetMeta = await targetMetadata(root, resolvedTarget, git, revision);
	const digest = createHash("sha256");
	for (const file of files) digest.update(file.path).update("\0").update(file.sha256).update("\n");
	for (const exclusion of exclusions) digest.update(exclusion.path).update("\0excluded\n");

	return {
		files,
		exclusions,
		target: {
			...targetMeta,
			targetId: `sha256:${createHash("sha256").update(root).digest("hex")}`,
			snapshotDigest: `svelka-security-snapshot/v1:sha256:${digest.digest("hex")}`,
		},
		displayName: basename(root),
		includePaths: targetPaths(target),
		mode: target === "working-tree"
			? "working_tree"
			: typeof target === "object" && !Array.isArray(target)
				? "diff"
				: deep
					? "deep_repository"
					: "repository",
	};
}

async function resolveOutputPath(outputDir: string): Promise<string> {
	const resolved = resolve(outputDir);
	const missing: string[] = [];
	let current = resolved;
	while (true) {
		try {
			const real = await realpath(current);
			return missing.length === 0 ? real : join(real, ...missing.reverse());
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				return resolved;
			}
			const parent = dirname(current);
			if (parent === current) return resolved;
			missing.push(basename(current));
			current = parent;
		}
	}
}

async function resolveGitTarget(root: string, target: SourceTarget): Promise<SourceTarget> {
	if (
		typeof target !== "object" ||
		Array.isArray(target) ||
		target === null ||
		!("base" in target)
	) return target;
	return {
		base: await resolveGitRevision(root, target.base),
		head: await resolveGitRevision(root, target.head ?? "HEAD"),
	};
}

async function resolveGitRevision(root: string, revision: string): Promise<string> {
	if (
		revision.trim() === "" ||
		revision.startsWith("-") ||
		revision.includes("\0") ||
		revision.includes("\n") ||
		revision.includes("\r")
	) {
		throw new Error(`Invalid Git revision: ${JSON.stringify(revision)}`);
	}
	const resolved = await gitText(root, [
		"rev-parse",
		"--verify",
		"--end-of-options",
		`${revision}^{commit}`,
	]);
	if (resolved === null || !/^[0-9a-f]{40,64}$/i.test(resolved)) {
		throw new Error(`Git revision does not resolve to a commit: ${JSON.stringify(revision)}`);
	}
	return resolved;
}

async function gitPaths(root: string, target: SourceTarget): Promise<string[]> {
	if (target === "working-tree") {
		const [unstaged, staged, untracked] = await Promise.all([
			gitZero(root, ["diff", "--no-ext-diff", "--name-only", "-z", "HEAD", "--"]),
			gitZero(root, ["diff", "--no-ext-diff", "--cached", "--name-only", "-z", "HEAD", "--"]),
			gitZero(root, ["ls-files", "--others", "--exclude-standard", "-z"]),
		]);
		return [...unstaged, ...staged, ...untracked];
	}
	if (Array.isArray(target)) {
		const all = await gitZero(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]);
		return all.filter((path) => target.some((scope) => path === scope || path.startsWith(`${scope.replace(/\/+$/, "")}/`)));
	}
	if (typeof target === "object" && target !== null && "base" in target) {
		return await gitZero(root, ["diff", "--no-ext-diff", "--name-only", "-z", target.base, target.head ?? "HEAD", "--"]);
	}
	return await gitZero(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]);
}

async function directoryPaths(root: string, outputRelative: string): Promise<string[]> {
	const paths: string[] = [];
	let visitedDirs = 0;
	async function walk(dir: string): Promise<void> {
		if (visitedDirs >= MAX_WALK_DIRS || paths.length >= MAX_WALK_FILES) return;
		visitedDirs++;
		let entries: Dirent[];
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (visitedDirs >= MAX_WALK_DIRS || paths.length >= MAX_WALK_FILES) return;
			if (entry.isSymbolicLink()) continue;
			const absolute = join(dir, entry.name);
			const rel = relative(root, absolute).replace(/\\/g, "/");
			if (!isSafeInventoryPath(rel)) continue;
			if (
				outputRelative &&
				!outputRelative.startsWith("..") &&
				(rel === outputRelative || rel.startsWith(`${outputRelative}/`))
			) {
				continue;
			}
			if (entry.isDirectory()) {
				if (!SKIP_DIRS.has(entry.name)) await walk(absolute);
			} else if (entry.isFile()) {
				paths.push(rel);
			}
		}
	}
	await walk(root);
	return paths;
}

async function readBoundedRegularFile(
	root: string,
	relPath: string,
): Promise<Buffer | { reason: string }> {
	const rootPrefix = root.endsWith(sep) ? root : `${root}${sep}`;
	const segments = relPath.split("/");
	let current = root;
	for (const segment of segments.slice(0, -1)) {
		current = join(current, segment);
		const segStat = await lstat(current);
		if (segStat.isSymbolicLink() || !segStat.isDirectory()) {
			return { reason: "Path traverses a symbolic link or non-directory." };
		}
	}

	const absolute = resolve(root, relPath);
	if (!absolute.startsWith(rootPrefix)) {
		return { reason: "Path escapes repository root." };
	}
	const parentReal = await realpath(dirname(absolute));
	if (parentReal !== root && !parentReal.startsWith(rootPrefix)) {
		return { reason: "Path escapes repository root via symbolic link." };
	}

	const leafStat = await lstat(absolute);
	if (leafStat.isSymbolicLink()) {
		return { reason: "Symbolic link excluded." };
	}
	if (!leafStat.isFile()) {
		return { reason: "Not a regular file." };
	}
	if (leafStat.size > MAX_FILE_BYTES) {
		return { reason: `File exceeds ${MAX_FILE_BYTES} bytes.` };
	}

	const openFlags =
		fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
	let handle: FileHandle | undefined;
	try {
		handle = await open(absolute, openFlags);
		const fdStat = await handle.stat();
		if (!fdStat.isFile()) {
			return { reason: "Not a regular file." };
		}
		if (fdStat.size > MAX_FILE_BYTES) {
			return { reason: `File exceeds ${MAX_FILE_BYTES} bytes.` };
		}
		const chunks: Buffer[] = [];
		const scratch = Buffer.allocUnsafe(16 * 1024);
		let total = 0;
		while (true) {
			const toRead = Math.min(scratch.length, MAX_FILE_BYTES + 1 - total);
			const { bytesRead } = await handle.read(scratch, 0, toRead, null);
			if (bytesRead === 0) break;
			total += bytesRead;
			if (total > MAX_FILE_BYTES) {
				return { reason: `File exceeds ${MAX_FILE_BYTES} bytes.` };
			}
			chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
		}
		return Buffer.concat(chunks, total);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ELOOP" || code === "EMLINK") {
			return { reason: "Symbolic link excluded." };
		}
		throw error;
	} finally {
		if (handle !== undefined) {
			await handle.close().catch(() => {});
		}
	}
}

async function loadInventoryFile(
	root: string,
	path: string,
	target: SourceTarget,
	git: boolean,
): Promise<InventoryFile | { reason: string }> {
	if (!isSafeInventoryPath(path)) {
		return { reason: "Unsafe inventory path." };
	}
	const normalizedPath = path.replace(/\\/g, "/");
	let buffer: Buffer;
	let diff = "";
	try {
		if (git && typeof target === "object" && !Array.isArray(target) && target !== null && "base" in target) {
			const head = target.head ?? "HEAD";
			buffer = await gitBuffer(root, ["show", "--end-of-options", `${head}:${normalizedPath}`, "--"]).catch(() => Buffer.alloc(0));
			diff = await gitText(root, ["diff", "--no-ext-diff", "--unified=40", target.base, head, "--", normalizedPath]) ?? "";
		} else {
			const readResult = await readBoundedRegularFile(root, normalizedPath);
			if (!Buffer.isBuffer(readResult)) return readResult;
			buffer = readResult;
			if (git && target === "working-tree") {
				diff = await gitText(root, ["diff", "--no-ext-diff", "--unified=40", "HEAD", "--", normalizedPath]) ?? "";
				const staged = await gitText(root, ["diff", "--no-ext-diff", "--cached", "--unified=40", "HEAD", "--", normalizedPath]) ?? "";
				diff = `${staged}\n${diff}`.trim();
			}
		}
	} catch (error) {
		return { reason: `Could not read file: ${error instanceof Error ? error.message : String(error)}` };
	}
	if (buffer.length > MAX_FILE_BYTES) return { reason: `File exceeds ${MAX_FILE_BYTES} bytes.` };
	if (buffer.includes(0)) return { reason: "Binary file." };
	const text = buffer.toString("utf8");
	const content = diff ? `${text}\n\n--- REVIEWED DIFF ---\n${diff}` : text;
	if (content.trim() === "") return { reason: "Empty or deleted file with no readable diff." };
	return {
		path: normalizedPath,
		content,
		sha256: createHash("sha256").update(content).digest("hex"),
	};
}

async function targetMetadata(
	root: string,
	target: SourceTarget,
	git: boolean,
	revision: string | null,
): Promise<{
	kind: "git_revision" | "git_worktree" | "git_diff" | "directory_snapshot";
	revision?: string;
	baseRevision?: string;
	headRevision?: string;
}> {
	if (!git) return { kind: "directory_snapshot" };
	if (typeof target === "object" && !Array.isArray(target) && target !== null && "base" in target) {
		const baseRevision = await gitText(root, ["rev-parse", "--verify", "--end-of-options", target.base]);
		const headRevision = await gitText(root, ["rev-parse", "--verify", "--end-of-options", target.head ?? "HEAD"]);
		return {
			kind: "git_diff",
			...(baseRevision ? { baseRevision } : {}),
			...(headRevision ? { headRevision } : {}),
		};
	}
	return {
		kind: "git_worktree",
		...(revision ? { revision } : {}),
	};
}

function targetPaths(target: SourceTarget): string[] {
	return Array.isArray(target) ? [...target] : ["."];
}

async function isGitRepository(root: string): Promise<boolean> {
	return (await gitText(root, ["rev-parse", "--is-inside-work-tree"])) === "true";
}

async function gitZero(root: string, args: string[]): Promise<string[]> {
	const buffer = await gitBuffer(root, args);
	return buffer.toString("utf8").split("\0").filter(Boolean).map((path) => path.replace(/\\/g, "/"));
}

async function gitText(root: string, args: string[]): Promise<string | null> {
	try {
		return (await gitBuffer(root, args)).toString("utf8").trim();
	} catch {
		return null;
	}
}

async function gitBuffer(root: string, args: string[]): Promise<Buffer> {
	const { stdout } = await execFileAsync("git", [...GIT_SAFE_PREFIX, ...args], {
		cwd: root,
		encoding: "buffer",
		env: safeGitEnv(),
		maxBuffer: 32 * 1024 * 1024,
		timeout: GIT_TIMEOUT_MS,
	});
	return stdout as Buffer;
}
