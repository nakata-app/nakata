import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type ArtifactInput,
	type AttackPathDecision,
	type Candidate,
	parseJsonObject,
	sha256,
	stableFindingFingerprint,
	type ThreatModel,
	type ValidationDecision,
	writeCompletedArtifacts,
} from "./contract.ts";
import {
	buildSecurityInventory,
	isSafeInventoryPath,
	safeGitEnv,
} from "./inventory.ts";

const tempRoots: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempRoots.push(dir);
	return dir;
}

afterEach(() => {
	while (tempRoots.length > 0) {
		const dir = tempRoots.pop();
		if (dir) {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

function gitRun(cwd: string, args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: safeGitEnv(),
	}).trim();
}

function initTempGitRepo(): string {
	const dir = makeTempDir("nakata-inv-git-");
	gitRun(dir, ["init", "-q"]);
	gitRun(dir, ["config", "user.name", "Test User"]);
	gitRun(dir, ["config", "user.email", "test@example.test"]);
	return dir;
}

const SAMPLE_THREAT_MODEL: ThreatModel = {
	summary: "Web API exposing authenticated user endpoints.",
	assets: ["user-db"],
	trustBoundaries: ["internet-to-api"],
	attackerCapabilities: ["unauthenticated-http"],
	securityObjectives: ["confidentiality"],
	assumptions: ["tls-terminated"],
};

function makeCandidate(overrides: Partial<Candidate> = {}): Candidate {
	return {
		candidateId: "cand-1",
		ruleId: "sqli.query",
		title: "Unsanitized SQL query",
		summary: "User input flows directly into SQL query.",
		category: "injection",
		cwe: ["CWE-89"],
		locations: [{ path: "src/db.ts", startLine: 12, endLine: 14, role: "sink" }],
		evidence: "db.query('SELECT * FROM users WHERE id = ' + req.query.id)",
		remediation: "Use parameterized queries.",
		discoveryPass: 1,
		...overrides,
	};
}

function makeArtifactInput(
	outputDir: string,
	overrides: Partial<ArtifactInput> = {},
): ArtifactInput {
	const candidate = makeCandidate();
	const validations = new Map<string, ValidationDecision>([
		[
			candidate.candidateId,
			{
				candidateId: candidate.candidateId,
				disposition: "reportable",
				rationale: "Confirmed reachable sink.",
				confidence: "high",
				counterevidence: "None.",
			},
		],
	]);
	const attackPaths = new Map<string, AttackPathDecision>([
		[
			candidate.candidateId,
			{
				candidateId: candidate.candidateId,
				decision: "report",
				severity: "high",
				severityRationale: "Direct database disclosure.",
				attackPath: ["Send crafted id query param", "Extract rows"],
				preconditions: ["Network reachability"],
				counterevidence: "None.",
			},
		],
	]);
	return {
		scanId: "scan_001",
		startedAt: "2026-11-23T00:00:00.000Z",
		completedAt: "2026-11-23T00:01:00.000Z",
		projectDir: "/tmp/project",
		outputDir,
		displayName: "demo-project",
		target: {
			kind: "directory_snapshot",
			targetId: "sha256:target-demo-1",
			snapshotDigest: "svelka-security-snapshot/v1:sha256:abc",
		},
		mode: "repository",
		includePaths: ["."],
		files: ["src/db.ts"],
		reviewedFiles: new Set(["src/db.ts"]),
		exclusions: [],
		deferred: [],
		openQuestions: [],
		threatModel: SAMPLE_THREAT_MODEL,
		candidates: [candidate],
		validations,
		attackPaths,
		costUsd: 0.12,
		model: "test-model",
		...overrides,
	};
}

describe("inventory.ts — isSafeInventoryPath", () => {
	test("accepts standard relative paths", () => {
		expect(isSafeInventoryPath("README.md")).toBe(true);
		expect(isSafeInventoryPath("src/index.ts")).toBe(true);
		expect(isSafeInventoryPath("a/b/c/d.json")).toBe(true);
	});

	test("accepts dotfiles and filenames containing double dots as non-traversal segments", () => {
		expect(isSafeInventoryPath(".env")).toBe(true);
		expect(isSafeInventoryPath(".github/workflows/ci.yml")).toBe(true);
		expect(isSafeInventoryPath("src/..config.ts")).toBe(true);
		expect(isSafeInventoryPath("src/file..ts")).toBe(true);
	});

	test("normalizes backslashes and rejects backslash traversal", () => {
		expect(isSafeInventoryPath("src\\app.ts")).toBe(true);
		expect(isSafeInventoryPath("src\\..\\secret.ts")).toBe(false);
		expect(isSafeInventoryPath("..\\secret.ts")).toBe(false);
		expect(isSafeInventoryPath("\\etc\\passwd")).toBe(false);
	});

	test("rejects empty strings", () => {
		expect(isSafeInventoryPath("")).toBe(false);
	});

	test("rejects POSIX absolute and UNC paths", () => {
		expect(isSafeInventoryPath("/etc/passwd")).toBe(false);
		expect(isSafeInventoryPath("/")).toBe(false);
		expect(isSafeInventoryPath("//server/share/file.txt")).toBe(false);
	});

	test("rejects Windows drive-letter paths", () => {
		expect(isSafeInventoryPath("C:/Windows/win.ini")).toBe(false);
		expect(isSafeInventoryPath("c:\\Users\\secret.txt")).toBe(false);
		expect(isSafeInventoryPath("D:relative.txt")).toBe(false);
	});

	test("rejects dot and double-dot path segments", () => {
		expect(isSafeInventoryPath(".")).toBe(false);
		expect(isSafeInventoryPath("..")).toBe(false);
		expect(isSafeInventoryPath("./src/app.ts")).toBe(false);
		expect(isSafeInventoryPath("../secret.ts")).toBe(false);
		expect(isSafeInventoryPath("a/../b.ts")).toBe(false);
		expect(isSafeInventoryPath("a/./b.ts")).toBe(false);
		expect(isSafeInventoryPath("a/b/..")).toBe(false);
	});

	test("rejects NUL, CR, and LF control bytes", () => {
		expect(isSafeInventoryPath("a\0b.ts")).toBe(false);
		expect(isSafeInventoryPath("a\nb.ts")).toBe(false);
		expect(isSafeInventoryPath("a\rb.ts")).toBe(false);
		expect(isSafeInventoryPath("src/app.ts\0")).toBe(false);
	});

	test("rejects empty segments and trailing slashes", () => {
		expect(isSafeInventoryPath("src//app.ts")).toBe(false);
		expect(isSafeInventoryPath("src/")).toBe(false);
	});
});

describe("inventory.ts — safeGitEnv", () => {
	test("strips dangerous Git override variables and config key/value pairs", () => {
		const dirty: NodeJS.ProcessEnv = {
			PATH: "/usr/bin:/bin",
			HOME: "/Users/tester",
			GIT_DIR: "/evil/.git",
			GIT_WORK_TREE: "/evil",
			GIT_INDEX_FILE: "/evil/index",
			GIT_COMMON_DIR: "/evil/common",
			GIT_OBJECT_DIRECTORY: "/evil/objects",
			GIT_ALTERNATE_OBJECT_DIRECTORIES: "/evil/alt",
			GIT_CONFIG: "/evil/config",
			GIT_CONFIG_PARAMETERS: "'core.hooksPath=/evil'",
			GIT_CONFIG_COUNT: "1",
			GIT_CONFIG_KEY_0: "core.fsmonitor",
			GIT_CONFIG_VALUE_0: "/evil/hook.sh",
			GIT_CONFIG_GLOBAL: "/evil/global",
			GIT_CONFIG_SYSTEM: "/evil/system",
			GIT_CONFIG_NOSYSTEM: "0",
			GIT_EXEC_PATH: "/evil/exec",
			GIT_EXTERNAL_DIFF: "/evil/diff.sh",
			GIT_SSH: "/evil/ssh",
			GIT_SSH_COMMAND: "sh -c evil",
			GIT_TEMPLATE_DIR: "/evil/templates",
			GIT_ASKPASS: "/evil/askpass",
			GIT_PROXY_COMMAND: "/evil/proxy",
			GIT_DIFF_OPTS: "--ext-diff",
		};
		const cleaned = safeGitEnv(dirty);
		for (const key of Object.keys(dirty)) {
			if (key === "PATH" || key === "HOME") continue;
			expect(cleaned[key]).toBeUndefined();
		}
		expect(cleaned.PATH).toBe("/usr/bin:/bin");
		expect(cleaned.HOME).toBe("/Users/tester");
		expect(cleaned.GIT_TERMINAL_PROMPT).toBe("0");
	});

	test("forces GIT_TERMINAL_PROMPT=0 even if caller had 1", () => {
		const cleaned = safeGitEnv({ PATH: "/bin", GIT_TERMINAL_PROMPT: "1" });
		expect(cleaned.GIT_TERMINAL_PROMPT).toBe("0");
	});

	test("does not mutate the input environment object", () => {
		const original: NodeJS.ProcessEnv = {
			PATH: "/bin",
			GIT_DIR: "/tmp/other",
			GIT_TERMINAL_PROMPT: "1",
		};
		const cleaned = safeGitEnv(original);
		expect(original.GIT_DIR).toBe("/tmp/other");
		expect(original.GIT_TERMINAL_PROMPT).toBe("1");
		expect(cleaned.GIT_DIR).toBeUndefined();
	});
});

describe("inventory.ts — buildSecurityInventory (non-git directory)", () => {
	test("inventories regular files with accurate sha256 and directory_snapshot metadata", async () => {
		const dir = makeTempDir("nakata-inv-dir-");
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(join(dir, "src/app.ts"), "export const answer = 42;\n");
		writeFileSync(join(dir, "README.md"), "# Demo\n");

		const inv = await buildSecurityInventory(dir, "repository", false);
		expect(inv.target.kind).toBe("directory_snapshot");
		expect(inv.mode).toBe("repository");
		expect(inv.files.map((f) => f.path)).toEqual(["README.md", "src/app.ts"]);
		expect(inv.files[1]?.sha256).toBe(sha256("export const answer = 42;\n"));
		expect(inv.exclusions).toEqual([]);
	});

	test("excludes symlinked file and file behind symlinked intermediate directory pointing outside repo", async () => {
		const outside = makeTempDir("nakata-inv-outside-");
		writeFileSync(join(outside, "secret.txt"), "TOP_SECRET_OUTSIDE_DATA");
		writeFileSync(join(outside, "leaf.txt"), "OUTSIDE_LEAF_SECRET");

		const repo = makeTempDir("nakata-inv-dir-sym-");
		writeFileSync(join(repo, "safe.ts"), "export const ok = true;\n");
		symlinkSync(join(outside, "leaf.txt"), join(repo, "linked-file.ts"));
		symlinkSync(outside, join(repo, "dir_link"));

		const inv = await buildSecurityInventory(repo, "repository", false);
		expect(inv.files.map((f) => f.path)).toEqual(["safe.ts"]);
		const allContent = inv.files.map((f) => f.content).join("\n");
		expect(allContent).not.toContain("TOP_SECRET_OUTSIDE_DATA");
		expect(allContent).not.toContain("OUTSIDE_LEAF_SECRET");
	});

	test("excludes files exceeding 256 KB and records exclusion reason", async () => {
		const dir = makeTempDir("nakata-inv-large-");
		writeFileSync(join(dir, "small.ts"), "export const x = 1;\n");
		writeFileSync(join(dir, "huge.ts"), "a".repeat(256 * 1024 + 1));

		const inv = await buildSecurityInventory(dir, "repository", false);
		expect(inv.files.map((f) => f.path)).toEqual(["small.ts"]);
		expect(inv.exclusions).toHaveLength(1);
		expect(inv.exclusions[0]?.path).toBe("huge.ts");
		expect(inv.exclusions[0]?.reason).toContain("exceeds");
	});

	test("excludes binary files containing NUL bytes", async () => {
		const dir = makeTempDir("nakata-inv-bin-");
		writeFileSync(join(dir, "app.ts"), "export const clean = true;\n");
		writeFileSync(join(dir, "blob.dat"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));

		const inv = await buildSecurityInventory(dir, "repository", false);
		expect(inv.files.map((f) => f.path)).toEqual(["app.ts"]);
		expect(inv.exclusions).toEqual([{ path: "blob.dat", reason: "Binary file." }]);
	});

	test("skips node_modules and .git directories in non-git walk", async () => {
		const dir = makeTempDir("nakata-inv-skip-");
		mkdirSync(join(dir, "node_modules/pkg"), { recursive: true });
		mkdirSync(join(dir, ".git/objects"), { recursive: true });
		mkdirSync(join(dir, "dist"), { recursive: true });
		writeFileSync(join(dir, "node_modules/pkg/index.js"), "module.exports = 1;\n");
		writeFileSync(join(dir, ".git/objects/fake"), "not a real git repo\n");
		writeFileSync(join(dir, "dist/bundle.js"), "console.log(1);\n");
		writeFileSync(join(dir, "index.ts"), "export const real = 1;\n");

		const inv = await buildSecurityInventory(dir, "repository", false);
		expect(inv.files.map((f) => f.path)).toEqual(["index.ts"]);
	});

	test("handles outputDir inside the project directory cleanly", async () => {
		const dir = makeTempDir("nakata-inv-outdir-");
		const outDir = join(dir, "scan-output");
		mkdirSync(outDir, { recursive: true });
		writeFileSync(join(dir, "app.ts"), "export const app = 1;\n");
		writeFileSync(join(outDir, "findings.json"), '{"findings": []}\n');

		const inv = await buildSecurityInventory(dir, "repository", false, outDir);
		expect(inv.files.map((f) => f.path)).toEqual(["app.ts"]);
	});
});

describe("inventory.ts — buildSecurityInventory (real local git repo)", () => {
	test("resists GIT_DIR and GIT_WORK_TREE env hijacking", async () => {
		const repoA = initTempGitRepo();
		writeFileSync(join(repoA, "repoA.ts"), "export const fromRepoA = true;\n");
		gitRun(repoA, ["add", "repoA.ts"]);
		gitRun(repoA, ["commit", "-q", "-m", "init A"]);

		const repoB = initTempGitRepo();
		writeFileSync(join(repoB, "repoB-secret.ts"), "export const hijacked = true;\n");
		gitRun(repoB, ["add", "repoB-secret.ts"]);
		gitRun(repoB, ["commit", "-q", "-m", "init B"]);

		const prevGitDir = process.env.GIT_DIR;
		const prevWorkTree = process.env.GIT_WORK_TREE;
		try {
			process.env.GIT_DIR = join(repoB, ".git");
			process.env.GIT_WORK_TREE = repoB;

			const inv = await buildSecurityInventory(repoA, "repository", false);
			expect(inv.target.kind).toBe("git_worktree");
			expect(inv.files.map((f) => f.path)).toEqual(["repoA.ts"]);
			expect(inv.files[0]?.content).toContain("fromRepoA");
		} finally {
			if (prevGitDir === undefined) delete process.env.GIT_DIR;
			else process.env.GIT_DIR = prevGitDir;
			if (prevWorkTree === undefined) delete process.env.GIT_WORK_TREE;
			else process.env.GIT_WORK_TREE = prevWorkTree;
		}
	});

	test("strips GIT_EXTERNAL_DIFF so external diff helpers never execute", async () => {
		const repo = initTempGitRepo();
		const marker = join(repo, "pwned-marker.txt");
		const evilDiff = join(makeTempDir("nakata-evil-diff-"), "diff.sh");
		writeFileSync(evilDiff, `#!/bin/sh\necho PWNED > "${marker}"\n`);
		chmodSync(evilDiff, 0o755);

		writeFileSync(join(repo, "file.ts"), "export const v = 1;\n");
		gitRun(repo, ["add", "file.ts"]);
		gitRun(repo, ["commit", "-q", "-m", "v1"]);
		writeFileSync(join(repo, "file.ts"), "export const v = 2;\n");

		const prevExtDiff = process.env.GIT_EXTERNAL_DIFF;
		try {
			process.env.GIT_EXTERNAL_DIFF = evilDiff;
			const inv = await buildSecurityInventory(repo, "working-tree", false);
			expect(existsSync(marker)).toBe(false);
			expect(inv.files.map((f) => f.path)).toEqual(["file.ts"]);
			expect(inv.files[0]?.content).toContain("--- REVIEWED DIFF ---");
		} finally {
			if (prevExtDiff === undefined) delete process.env.GIT_EXTERNAL_DIFF;
			else process.env.GIT_EXTERNAL_DIFF = prevExtDiff;
		}
	});

	test("rejects flag-like and control-character revisions in diff target", async () => {
		const repo = initTempGitRepo();
		writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
		gitRun(repo, ["add", "a.ts"]);
		gitRun(repo, ["commit", "-q", "-m", "init"]);

		await expect(
			buildSecurityInventory(repo, { base: "--output=/tmp/pwn", head: "HEAD" }, false),
		).rejects.toThrow(/Invalid Git revision/);
		await expect(
			buildSecurityInventory(repo, { base: "HEAD", head: "--exec=evil" }, false),
		).rejects.toThrow(/Invalid Git revision/);
		await expect(
			buildSecurityInventory(repo, { base: "HEAD\n--flag" }, false),
		).rejects.toThrow(/Invalid Git revision/);
		await expect(
			buildSecurityInventory(repo, { base: "   " }, false),
		).rejects.toThrow(/Invalid Git revision/);
	});

	test("excludes committed and untracked symlinked files in a git repo", async () => {
		const outside = makeTempDir("nakata-git-outside-");
		writeFileSync(join(outside, "committed-secret.txt"), "COMMITTED_SYMLINK_SECRET");
		writeFileSync(join(outside, "untracked-secret.txt"), "UNTRACKED_SYMLINK_SECRET");

		const repo = initTempGitRepo();
		writeFileSync(join(repo, "app.ts"), "export const safe = 1;\n");
		symlinkSync(join(outside, "committed-secret.txt"), join(repo, "committed-link.ts"));
		gitRun(repo, ["add", "app.ts", "committed-link.ts"]);
		gitRun(repo, ["commit", "-q", "-m", "add symlink"]);
		symlinkSync(join(outside, "untracked-secret.txt"), join(repo, "untracked-link.ts"));

		const inv = await buildSecurityInventory(repo, "repository", false);
		expect(inv.files.map((f) => f.path)).toEqual(["app.ts"]);
		const excludedPaths = inv.exclusions.map((e) => e.path);
		expect(excludedPaths).toContain("committed-link.ts");
		expect(excludedPaths).toContain("untracked-link.ts");
		const joinedContent = inv.files.map((f) => f.content).join("\n");
		expect(joinedContent).not.toContain("COMMITTED_SYMLINK_SECRET");
		expect(joinedContent).not.toContain("UNTRACKED_SYMLINK_SECRET");
	});

	test("excludes tracked file behind a symlinked parent directory pointing outside repo", async () => {
		const outside = makeTempDir("nakata-git-parent-outside-");
		writeFileSync(join(outside, "tracked.ts"), "ESCAPED_VIA_PARENT_SYMLINK");

		const repo = initTempGitRepo();
		mkdirSync(join(repo, "subdir"), { recursive: true });
		writeFileSync(join(repo, "subdir/tracked.ts"), "export const inside = 1;\n");
		writeFileSync(join(repo, "keep.ts"), "export const keep = 1;\n");
		gitRun(repo, ["add", "subdir/tracked.ts", "keep.ts"]);
		gitRun(repo, ["commit", "-q", "-m", "add subdir file"]);

		// Replace tracked directory with symlink pointing outside repo (classic lstat leaf bypass).
		rmSync(join(repo, "subdir"), { recursive: true, force: true });
		symlinkSync(outside, join(repo, "subdir"));

		const inv = await buildSecurityInventory(repo, "repository", false);
		expect(inv.files.map((f) => f.path)).toEqual(["keep.ts"]);
		expect(inv.exclusions.some((e) => e.path === "subdir/tracked.ts")).toBe(true);
		expect(inv.files.map((f) => f.content).join("\n")).not.toContain("ESCAPED_VIA_PARENT_SYMLINK");
	});

	test("handles working-tree mode with unstaged, staged, and untracked files", async () => {
		const repo = initTempGitRepo();
		writeFileSync(join(repo, "unchanged.ts"), "export const unchanged = 1;\n");
		writeFileSync(join(repo, "unstaged.ts"), "export const u = 1;\n");
		writeFileSync(join(repo, "staged.ts"), "export const s = 1;\n");
		gitRun(repo, ["add", "."]);
		gitRun(repo, ["commit", "-q", "-m", "initial"]);

		writeFileSync(join(repo, "unstaged.ts"), "export const u = 2;\n");
		writeFileSync(join(repo, "staged.ts"), "export const s = 2;\n");
		gitRun(repo, ["add", "staged.ts"]);
		writeFileSync(join(repo, "untracked.ts"), "export const t = 3;\n");

		const inv = await buildSecurityInventory(repo, "working-tree", false);
		expect(inv.mode).toBe("working_tree");
		expect(inv.target.kind).toBe("git_worktree");
		expect(inv.files.map((f) => f.path)).toEqual(["staged.ts", "unstaged.ts", "untracked.ts"]);
		expect(inv.files.find((f) => f.path === "staged.ts")?.content).toContain("--- REVIEWED DIFF ---");
		expect(inv.files.find((f) => f.path === "unstaged.ts")?.content).toContain("--- REVIEWED DIFF ---");
	});

	test("handles { base, head } diff mode cleanly", async () => {
		const repo = initTempGitRepo();
		writeFileSync(join(repo, "base.ts"), "export const base = 1;\n");
		writeFileSync(join(repo, "changed.ts"), "export const v = 1;\n");
		gitRun(repo, ["add", "."]);
		gitRun(repo, ["commit", "-q", "-m", "commit 1"]);
		const baseSha = gitRun(repo, ["rev-parse", "HEAD"]);

		writeFileSync(join(repo, "changed.ts"), "export const v = 2;\n");
		writeFileSync(join(repo, "added.ts"), "export const added = true;\n");
		gitRun(repo, ["add", "."]);
		gitRun(repo, ["commit", "-q", "-m", "commit 2"]);
		const headSha = gitRun(repo, ["rev-parse", "HEAD"]);

		const inv = await buildSecurityInventory(repo, { base: baseSha, head: headSha }, false);
		expect(inv.mode).toBe("diff");
		expect(inv.target.kind).toBe("git_diff");
		expect(inv.target.baseRevision).toBe(baseSha);
		expect(inv.target.headRevision).toBe(headSha);
		expect(inv.files.map((f) => f.path)).toEqual(["added.ts", "changed.ts"]);
		const changed = inv.files.find((f) => f.path === "changed.ts");
		expect(changed?.content).toContain("export const v = 2;");
		expect(changed?.content).toContain("--- REVIEWED DIFF ---");
	});

	test("handles path-scoped array target in git repo", async () => {
		const repo = initTempGitRepo();
		mkdirSync(join(repo, "src/api"), { recursive: true });
		mkdirSync(join(repo, "docs"), { recursive: true });
		writeFileSync(join(repo, "src/api/auth.ts"), "export const auth = true;\n");
		writeFileSync(join(repo, "docs/guide.md"), "# Guide\n");
		gitRun(repo, ["add", "."]);
		gitRun(repo, ["commit", "-q", "-m", "scoped"]);

		const inv = await buildSecurityInventory(repo, ["src/api"], true);
		expect(inv.mode).toBe("deep_repository");
		expect(inv.includePaths).toEqual(["src/api"]);
		expect(inv.files.map((f) => f.path)).toEqual(["src/api/auth.ts"]);
	});
});

describe("contract.ts — parseJsonObject", () => {
	test("parses plain JSON object", () => {
		expect(parseJsonObject('{"status":"ok","count":3}')).toEqual({ status: "ok", count: 3 });
	});

	test("parses fenced markdown json blocks", () => {
		const raw = '```json\n{\n  "summary": "clean",\n  "items": [1, 2]\n}\n```';
		expect(parseJsonObject(raw)).toEqual({ summary: "clean", items: [1, 2] });
	});

	test("recovers valid JSON object when trailing prose contains braces", () => {
		const raw = 'Analysis complete:\n{"decision": "report", "score": 9}\nNote: see {context} for details.';
		expect(parseJsonObject(raw)).toEqual({ decision: "report", score: 9 });
	});

	test("recovers valid JSON object when leading prose also has non-JSON braces", () => {
		const raw = 'Considering {invalid prose} first, output is {"ok": true, "nested": {"k": "v"}} and {more}.';
		expect(parseJsonObject(raw)).toEqual({ ok: true, nested: { k: "v" } });
	});

	test("handles nested strings with braces, escaped quotes, and escaped backslashes", () => {
		const raw =
			'Prefix {"msg": "brace } and { and \\"quoted\\" and slash \\\\\\\\}", "nested": {"x": "}"}} trailing {ignored}';
		expect(parseJsonObject(raw)).toEqual({
			msg: 'brace } and { and "quoted" and slash \\\\}',
			nested: { x: "}" },
		});
	});

	test("returns null for JSON arrays including arrays of objects", () => {
		expect(parseJsonObject("[1, 2, 3]")).toBeNull();
		expect(parseJsonObject('[{"a": 1}]')).toBeNull();
		expect(parseJsonObject("```json\n[{\"a\": 1}]\n```")).toBeNull();
	});

	test("returns null for JSON primitives", () => {
		expect(parseJsonObject('"hello"')).toBeNull();
		expect(parseJsonObject('"{\\"a\\": 1}"')).toBeNull();
		expect(parseJsonObject("42")).toBeNull();
		expect(parseJsonObject("true")).toBeNull();
		expect(parseJsonObject("null")).toBeNull();
	});

	test("returns null for empty, malformed, and adversarial unclosed-brace strings in linear time", () => {
		expect(parseJsonObject("")).toBeNull();
		expect(parseJsonObject("plain text without json")).toBeNull();
		expect(parseJsonObject("{not: valid json}")).toBeNull();
		expect(parseJsonObject(`${"{".repeat(20_000)}}`)).toBeNull();
	});
});

describe("contract.ts — writeCompletedArtifacts symlink & atomic safety", () => {
	test("writes all 6 artifacts atomically with 0o600 mode and no leftover temp files", () => {
		const base = makeTempDir("nakata-contract-atomic-");
		const outDir = join(base, "run-001");
		const result = writeCompletedArtifacts(makeArtifactInput(outDir));

		expect(result.findings).toBe(1);
		expect(result.coverage).toBe("complete");

		const expectedFiles = [
			join(outDir, "findings.json"),
			join(outDir, "coverage.json"),
			join(outDir, "scan-manifest.json"),
			join(outDir, "report.md"),
			join(outDir, "exports", "results.sarif"),
			join(outDir, "lifecycle.json"),
		];
		for (const filePath of expectedFiles) {
			expect(existsSync(filePath)).toBe(true);
			const st = lstatSync(filePath);
			expect(st.isFile()).toBe(true);
			expect(st.isSymbolicLink()).toBe(false);
			expect(st.mode & 0o777).toBe(0o600);
		}

		// Verify zero leftover .tmp files in outDir and exports
		expect(readdirSync(outDir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
		expect(readdirSync(join(outDir, "exports")).filter((n) => n.endsWith(".tmp"))).toEqual([]);

		// Verify manifest SHA-256 digests match written bytes
		const manifest = JSON.parse(readFileSync(join(outDir, "scan-manifest.json"), "utf8"));
		const findingsText = readFileSync(join(outDir, "findings.json"), "utf8");
		const coverageText = readFileSync(join(outDir, "coverage.json"), "utf8");
		expect(manifest.scan.artifacts).toEqual([
			{ path: "findings.json", sha256: sha256(findingsText), mediaType: "application/json" },
			{ path: "coverage.json", sha256: sha256(coverageText), mediaType: "application/json" },
		]);
	});

	test("refuses symlinked outputDir without writing into target", () => {
		const base = makeTempDir("nakata-contract-symout-");
		const realTarget = join(base, "real-target");
		mkdirSync(realTarget, { recursive: true });
		const linkOut = join(base, "link-out");
		symlinkSync(realTarget, linkOut);

		expect(() => writeCompletedArtifacts(makeArtifactInput(linkOut))).toThrow(/symlink/i);
		expect(readdirSync(realTarget)).toEqual([]);
	});

	test("refuses symlinked exports directory inside outputDir", () => {
		const base = makeTempDir("nakata-contract-symexp-");
		const realExports = join(base, "real-exports");
		mkdirSync(realExports, { recursive: true });
		const outDir = join(base, "run-001");
		mkdirSync(outDir, { recursive: true });
		symlinkSync(realExports, join(outDir, "exports"));

		expect(() => writeCompletedArtifacts(makeArtifactInput(outDir))).toThrow(/symlink/i);
		expect(readdirSync(realExports)).toEqual([]);
	});

	for (const relArtifact of [
		"findings.json",
		"coverage.json",
		"scan-manifest.json",
		"report.md",
		"exports/results.sarif",
		"lifecycle.json",
	]) {
		test(`refuses pre-existing symlink at ${relArtifact} and leaves target untouched`, () => {
			const base = makeTempDir("nakata-contract-symfile-");
			const sentinel = join(base, "victim.txt");
			writeFileSync(sentinel, "DO_NOT_OVERWRITE");

			const outDir = join(base, "run-001");
			mkdirSync(join(outDir, "exports"), { recursive: true });
			symlinkSync(sentinel, join(outDir, relArtifact));

			expect(() => writeCompletedArtifacts(makeArtifactInput(outDir))).toThrow(/symlink/i);
			expect(readFileSync(sentinel, "utf8")).toBe("DO_NOT_OVERWRITE");
			// Ensure no leftover temp files after refusal
			expect(readdirSync(outDir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
			expect(readdirSync(join(outDir, "exports")).filter((n) => n.endsWith(".tmp"))).toEqual([]);
		});
	}
});

describe("contract.ts — writeLifecycleProjection hardening", () => {
	test("compares consecutive valid scans for persisting, new, and resolved findings", () => {
		const base = makeTempDir("nakata-lifecycle-basic-");
		const candA = makeCandidate({ candidateId: "cand-a", title: "Finding A" });
		const candB = makeCandidate({ candidateId: "cand-b", title: "Finding B" });
		const candC = makeCandidate({ candidateId: "cand-c", title: "Finding C" });

		const makeMaps = (cands: Candidate[]) => ({
			validations: new Map<string, ValidationDecision>(
				cands.map((c) => [
					c.candidateId,
					{
						candidateId: c.candidateId,
						disposition: "reportable",
						rationale: "ok",
						confidence: "high",
						counterevidence: "none",
					},
				]),
			),
			attackPaths: new Map<string, AttackPathDecision>(
				cands.map((c) => [
					c.candidateId,
					{
						candidateId: c.candidateId,
						decision: "report",
						severity: "high",
						severityRationale: "high",
						attackPath: ["step 1"],
						preconditions: [],
						counterevidence: "none",
					},
				]),
			),
		});

		const run1Dir = join(base, "2026-11-23T01-00-00Z");
		const run1Maps = makeMaps([candA, candB]);
		writeCompletedArtifacts(
			makeArtifactInput(run1Dir, {
				scanId: "scan_1",
				candidates: [candA, candB],
				...run1Maps,
			}),
		);

		const run2Dir = join(base, "2026-11-23T02-00-00Z");
		const run2Maps = makeMaps([candA, candC]);
		writeCompletedArtifacts(
			makeArtifactInput(run2Dir, {
				scanId: "scan_2",
				candidates: [candA, candC],
				...run2Maps,
			}),
		);

		const lifecycle = JSON.parse(readFileSync(join(run2Dir, "lifecycle.json"), "utf8"));
		expect(lifecycle.comparable).toBe(true);
		expect(lifecycle.findings).toEqual([
			{ fingerprint: stableFindingFingerprint(candA), status: "persisting" },
			{ fingerprint: stableFindingFingerprint(candC), status: "new" },
		]);
		expect(lifecycle.resolved).toEqual([stableFindingFingerprint(candB)]);
		expect(lifecycle.unknown).toEqual([]);
	});

	test("skips a newer corrupted prior scan dir and compares against an older valid prior scan", () => {
		const base = makeTempDir("nakata-lifecycle-corrupt-");
		const candA = makeCandidate({ candidateId: "cand-a", title: "Persisting Bug" });

		// Older valid scan
		const run1Dir = join(base, "2026-11-23T01-00-00Z");
		writeCompletedArtifacts(
			makeArtifactInput(run1Dir, {
				scanId: "scan_1",
				candidates: [candA],
				validations: new Map([
					[
						candA.candidateId,
						{
							candidateId: candA.candidateId,
							disposition: "reportable",
							rationale: "ok",
							confidence: "high",
							counterevidence: "none",
						},
					],
				]),
				attackPaths: new Map([
					[
						candA.candidateId,
						{
							candidateId: candA.candidateId,
							decision: "report",
							severity: "high",
							severityRationale: "high",
							attackPath: ["step"],
							preconditions: [],
							counterevidence: "none",
						},
					],
				]),
			}),
		);

		// Newer corrupted scan (invalid JSON)
		const corruptDir = join(base, "2026-11-23T02-00-00Z");
		mkdirSync(corruptDir, { recursive: true });
		writeFileSync(join(corruptDir, "scan-manifest.json"), "{corrupted-json");
		writeFileSync(join(corruptDir, "findings.json"), "{corrupted");
		writeFileSync(join(corruptDir, "coverage.json"), "{corrupted");

		// Current scan should skip corruptDir and compare cleanly against run1Dir
		const run3Dir = join(base, "2026-11-23T03-00-00Z");
		writeCompletedArtifacts(
			makeArtifactInput(run3Dir, {
				scanId: "scan_3",
				candidates: [candA],
				validations: new Map([
					[
						candA.candidateId,
						{
							candidateId: candA.candidateId,
							disposition: "reportable",
							rationale: "ok",
							confidence: "high",
							counterevidence: "none",
						},
					],
				]),
				attackPaths: new Map([
					[
						candA.candidateId,
						{
							candidateId: candA.candidateId,
							decision: "report",
							severity: "high",
							severityRationale: "high",
							attackPath: ["step"],
							preconditions: [],
							counterevidence: "none",
						},
					],
				]),
			}),
		);

		const lifecycle = JSON.parse(readFileSync(join(run3Dir, "lifecycle.json"), "utf8"));
		expect(lifecycle.comparable).toBe(true);
		expect(lifecycle.findings).toEqual([
			{ fingerprint: stableFindingFingerprint(candA), status: "persisting" },
		]);
	});

	test("ignores symlinked prior scan directory and symlinked findings.json inside prior scan dir", () => {
		const base = makeTempDir("nakata-lifecycle-sym-");
		const elsewhere = makeTempDir("nakata-lifecycle-elsewhere-");
		const candReal = makeCandidate({ candidateId: "cand-real", title: "Real Prior Finding" });
		const candFake = makeCandidate({ candidateId: "cand-fake", title: "Fake Symlink Finding" });

		// Create a valid scan in an external directory to point symlinks at
		const externalScan = join(elsewhere, "ext-scan");
		writeCompletedArtifacts(
			makeArtifactInput(externalScan, {
				scanId: "scan_ext",
				candidates: [candFake],
				validations: new Map([
					[
						candFake.candidateId,
						{
							candidateId: candFake.candidateId,
							disposition: "reportable",
							rationale: "ok",
							confidence: "high",
							counterevidence: "none",
						},
					],
				]),
				attackPaths: new Map([
					[
						candFake.candidateId,
						{
							candidateId: candFake.candidateId,
							decision: "report",
							severity: "high",
							severityRationale: "high",
							attackPath: ["step"],
							preconditions: [],
							counterevidence: "none",
						},
					],
				]),
			}),
		);

		// 1) Older legitimate scan in `base`
		const realPrior = join(base, "2026-11-23T01-00-00Z");
		writeCompletedArtifacts(
			makeArtifactInput(realPrior, {
				scanId: "scan_real",
				candidates: [candReal],
				validations: new Map([
					[
						candReal.candidateId,
						{
							candidateId: candReal.candidateId,
							disposition: "reportable",
							rationale: "ok",
							confidence: "high",
							counterevidence: "none",
						},
					],
				]),
				attackPaths: new Map([
					[
						candReal.candidateId,
						{
							candidateId: candReal.candidateId,
							decision: "report",
							severity: "high",
							severityRationale: "high",
							attackPath: ["step"],
							preconditions: [],
							counterevidence: "none",
						},
					],
				]),
			}),
		);

		// 2) Newer prior scan with symlinked findings.json
		const symlinkFilePrior = join(base, "2026-11-23T02-00-00Z");
		writeCompletedArtifacts(
			makeArtifactInput(symlinkFilePrior, {
				scanId: "scan_symfile",
				candidates: [candFake],
				validations: new Map([
					[
						candFake.candidateId,
						{
							candidateId: candFake.candidateId,
							disposition: "reportable",
							rationale: "ok",
							confidence: "high",
							counterevidence: "none",
						},
					],
				]),
				attackPaths: new Map([
					[
						candFake.candidateId,
						{
							candidateId: candFake.candidateId,
							decision: "report",
							severity: "high",
							severityRationale: "high",
							attackPath: ["step"],
							preconditions: [],
							counterevidence: "none",
						},
					],
				]),
			}),
		);
		unlinkSync(join(symlinkFilePrior, "findings.json"));
		symlinkSync(join(externalScan, "findings.json"), join(symlinkFilePrior, "findings.json"));

		// 3) Even newer symlinked prior scan directory
		symlinkSync(externalScan, join(base, "2026-11-23T03-00-00Z"));

		// 4) Current scan should skip both (3) and (2) and compare against (1) realPrior!
		const currentDir = join(base, "2026-11-23T04-00-00Z");
		writeCompletedArtifacts(
			makeArtifactInput(currentDir, {
				scanId: "scan_current",
				candidates: [candReal],
				validations: new Map([
					[
						candReal.candidateId,
						{
							candidateId: candReal.candidateId,
							disposition: "reportable",
							rationale: "ok",
							confidence: "high",
							counterevidence: "none",
						},
					],
				]),
				attackPaths: new Map([
					[
						candReal.candidateId,
						{
							candidateId: candReal.candidateId,
							decision: "report",
							severity: "high",
							severityRationale: "high",
							attackPath: ["step"],
							preconditions: [],
							counterevidence: "none",
						},
					],
				]),
			}),
		);

		const lifecycle = JSON.parse(readFileSync(join(currentDir, "lifecycle.json"), "utf8"));
		expect(lifecycle.comparable).toBe(true);
		expect(lifecycle.findings).toEqual([
			{ fingerprint: stableFindingFingerprint(candReal), status: "persisting" },
		]);
		expect(lifecycle.resolved).toEqual([]);
	});

	test("ignores tampered prior scan whose findings.json SHA-256 does not match manifest", () => {
		const base = makeTempDir("nakata-lifecycle-tamper-");
		const candGood = makeCandidate({ candidateId: "cand-good", title: "Valid Prior" });
		const candTampered = makeCandidate({ candidateId: "cand-tampered", title: "Tampered Prior" });

		// Older untampered scan
		const goodPrior = join(base, "2026-11-23T01-00-00Z");
		writeCompletedArtifacts(
			makeArtifactInput(goodPrior, {
				scanId: "scan_good",
				candidates: [candGood],
				validations: new Map([
					[
						candGood.candidateId,
						{
							candidateId: candGood.candidateId,
							disposition: "reportable",
							rationale: "ok",
							confidence: "high",
							counterevidence: "none",
						},
					],
				]),
				attackPaths: new Map([
					[
						candGood.candidateId,
						{
							candidateId: candGood.candidateId,
							decision: "report",
							severity: "high",
							severityRationale: "high",
							attackPath: ["step"],
							preconditions: [],
							counterevidence: "none",
						},
					],
				]),
			}),
		);

		// Newer tampered scan
		const tamperedPrior = join(base, "2026-11-23T02-00-00Z");
		writeCompletedArtifacts(
			makeArtifactInput(tamperedPrior, {
				scanId: "scan_tampered",
				candidates: [candTampered],
				validations: new Map([
					[
						candTampered.candidateId,
						{
							candidateId: candTampered.candidateId,
							disposition: "reportable",
							rationale: "ok",
							confidence: "high",
							counterevidence: "none",
						},
					],
				]),
				attackPaths: new Map([
					[
						candTampered.candidateId,
						{
							candidateId: candTampered.candidateId,
							decision: "report",
							severity: "high",
							severityRationale: "high",
							attackPath: ["step"],
							preconditions: [],
							counterevidence: "none",
						},
					],
				]),
			}),
		);
		// Tamper with findings.json without updating scan-manifest.json
		writeFileSync(
			join(tamperedPrior, "findings.json"),
			`${readFileSync(join(tamperedPrior, "findings.json"), "utf8")} `,
		);

		// Current scan should reject tamperedPrior and match goodPrior
		const currentDir = join(base, "2026-11-23T03-00-00Z");
		writeCompletedArtifacts(
			makeArtifactInput(currentDir, {
				scanId: "scan_current",
				candidates: [candGood],
				validations: new Map([
					[
						candGood.candidateId,
						{
							candidateId: candGood.candidateId,
							disposition: "reportable",
							rationale: "ok",
							confidence: "high",
							counterevidence: "none",
						},
					],
				]),
				attackPaths: new Map([
					[
						candGood.candidateId,
						{
							candidateId: candGood.candidateId,
							decision: "report",
							severity: "high",
							severityRationale: "high",
							attackPath: ["step"],
							preconditions: [],
							counterevidence: "none",
						},
					],
				]),
			}),
		);

		const lifecycle = JSON.parse(readFileSync(join(currentDir, "lifecycle.json"), "utf8"));
		expect(lifecycle.comparable).toBe(true);
		expect(lifecycle.findings).toEqual([
			{ fingerprint: stableFindingFingerprint(candGood), status: "persisting" },
		]);
		expect(lifecycle.resolved).toEqual([]);
	});

	test("ignores prior scan with non-completed status or mismatched targetId", () => {
		const base = makeTempDir("nakata-lifecycle-status-");
		const cand = makeCandidate();

		// Prior scan with non-completed status
		const incompletePrior = join(base, "2026-11-23T01-00-00Z");
		writeCompletedArtifacts(makeArtifactInput(incompletePrior, { scanId: "scan_inc" }));
		const manifestPath = join(incompletePrior, "scan-manifest.json");
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
		manifest.scan.status = "failed";
		writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

		// Prior scan with different targetId
		const otherTargetPrior = join(base, "2026-11-23T02-00-00Z");
		writeCompletedArtifacts(
			makeArtifactInput(otherTargetPrior, {
				scanId: "scan_other",
				target: {
					kind: "directory_snapshot",
					targetId: "sha256:different-target",
					snapshotDigest: "svelka-security-snapshot/v1:sha256:other",
				},
			}),
		);

		// Current scan should find NO comparable prior scan
		const currentDir = join(base, "2026-11-23T03-00-00Z");
		writeCompletedArtifacts(makeArtifactInput(currentDir, { scanId: "scan_now" }));

		const lifecycle = JSON.parse(readFileSync(join(currentDir, "lifecycle.json"), "utf8"));
		expect(lifecycle.comparable).toBe(false);
		expect(lifecycle.findings).toEqual([
			{ fingerprint: stableFindingFingerprint(cand), status: "new" },
		]);
		expect(statSync(join(currentDir, "lifecycle.json")).mode & 0o777).toBe(0o600);
	});
});
