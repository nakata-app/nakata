import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { observedFixtureEvidence } from "../agent/verification-test-fixture.ts";
import { swarmStartTool } from "../tools/swarm.ts";
import type { ToolContext } from "../tools/types.ts";
import { cancelSessionSwarms, swarmStatus, waitForSwarmNotifications } from "./runtime.ts";

const tempDirs: string[] = [];
const prevNakataHome = process.env.NAKATA_RUNTIME_HOME;
const prevSvelkaHome = process.env.SVELKA_RUNTIME_HOME;
const prevWorktreeEnv = process.env.NAKATA_SWARM_WORKTREE;

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function git(cwd: string, args: string[]): string {
	const res = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
	if (res.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
	}
	return (res.stdout ?? "").trim();
}

function initGitRepo(): string {
	const repo = makeTempDir("nakata-swarm-wt-repo-");
	git(repo, ["init", "-q"]);
	git(repo, ["config", "user.name", "Test"]);
	git(repo, ["config", "user.email", "test@nakata.local"]);
	writeFileSync(join(repo, "shared.txt"), "base-line\n");
	git(repo, ["add", "."]);
	git(repo, ["commit", "-q", "-m", "init"]);
	return repo;
}

async function waitDone(ctx: ToolContext, id: string) {
	while (swarmStatus(ctx.cwd, ctx.swarmSessionId!, id).status === "running") {
		await waitForSwarmNotifications(ctx.cwd, ctx.swarmSessionId!);
	}
	return swarmStatus(ctx.cwd, ctx.swarmSessionId!, id);
}

afterEach(() => {
	if (prevNakataHome === undefined) delete process.env.NAKATA_RUNTIME_HOME;
	else process.env.NAKATA_RUNTIME_HOME = prevNakataHome;
	if (prevSvelkaHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
	else process.env.SVELKA_RUNTIME_HOME = prevSvelkaHome;
	if (prevWorktreeEnv === undefined) delete process.env.NAKATA_SWARM_WORKTREE;
	else process.env.NAKATA_SWARM_WORKTREE = prevWorktreeEnv;
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("SwarmStart worktree-isolated parallel coding agents", () => {
	test("runs 12 coding agents concurrently in isolated git worktrees, verifies each in its worktree, and merges all 12 files cleanly", async () => {
		const runtimeHome = makeTempDir("nakata-swarm-wt-home-");
		process.env.NAKATA_RUNTIME_HOME = runtimeHome;
		process.env.SVELKA_RUNTIME_HOME = runtimeHome;

		const repo = initGitRepo();
		let liveWriters = 0;
		let peakWriters = 0;
		const seenWriterCwds = new Set<string>();
		const seenVerifierCwds = new Map<string, string>();

		const ctx: ToolContext = {
			cwd: repo,
			env: {},
			readFileState: new Map(),
			swarmSessionId: "parallel-12",
			spawnAgent: async (args) => {
				const workCwd = args.cwd ?? repo;
				if (args.description?.startsWith("Verify:")) {
					const idxMatch = /module-(\d+)/.exec(args.description);
					const file = join(workCwd, `module-${idxMatch![1]}.ts`);
					expect(existsSync(file)).toBe(true);
					seenVerifierCwds.set(args.description, workCwd);
					return observedFixtureEvidence(args.verificationScope, workCwd);
				}
				const idxMatch = /module-(\d+)/.exec(args.description ?? "");
				const idx = idxMatch![1]!;
				expect(workCwd).not.toBe(repo);
				seenWriterCwds.add(workCwd);
				peakWriters = Math.max(peakWriters, ++liveWriters);
				await Bun.sleep(40);
				writeFileSync(join(workCwd, `module-${idx}.ts`), `export const mod${idx} = ${idx};\n`);
				liveWriters--;
				return {
					content: `Wrote module-${idx}.ts\nSVELKA_EVIDENCE: {"summary":"created module-${idx}.ts","claims":[{"claim":"wrote module-${idx}.ts","evidence":["module-${idx}.ts:1"]}],"verification":["write"],"uncertainties":[]}`,
				};
			},
		};

		try {
			const tasks = Array.from({ length: 12 }, (_, i) => ({
				title: `Create module-${i}`,
				prompt: `Create module-${i}.ts`,
				success: `module-${i}.ts exists`,
				readOnly: false,
			}));
			const started = await swarmStartTool.execute({ isolation: "worktree", tasks }, ctx);
			expect(started.isError).not.toBe(true);
			const parsed = JSON.parse(started.content);
			expect(parsed.intelligence.parallelWrites).toBe(true);
			expect(parsed.intelligence.workerCount).toBeGreaterThanOrEqual(12);

			const status = await waitDone(ctx, parsed.runId);
			expect(status.status).toBe("completed");
			expect(peakWriters).toBeGreaterThanOrEqual(4);
			expect(seenWriterCwds.size).toBe(12);
			expect(seenVerifierCwds.size).toBe(12);

			// All 12 files merged back cleanly into the main repo
			for (let i = 0; i < 12; i++) {
				const mergedFile = join(repo, `module-${i}.ts`);
				expect(existsSync(mergedFile)).toBe(true);
				expect(readFileSync(mergedFile, "utf8")).toContain(`export const mod${i} = ${i};`);
			}
			// Temporary worktrees and swarm branches cleaned up
			const wtList = git(repo, ["worktree", "list"]);
			expect(wtList.split("\n")).toHaveLength(1);
			const branches = git(repo, ["branch", "--list", "swarm/*"]);
			expect(branches).toBe("");
		} finally {
			await cancelSessionSwarms(ctx.cwd, ctx.swarmSessionId!);
		}
	});

	test("merge conflict aborts cleanly, preserves the conflicted branch/worktree, and keeps main working tree clean", async () => {
		const runtimeHome = makeTempDir("nakata-swarm-wt-conflict-home-");
		process.env.NAKATA_RUNTIME_HOME = runtimeHome;
		process.env.SVELKA_RUNTIME_HOME = runtimeHome;

		const repo = initGitRepo();
		const ctx: ToolContext = {
			cwd: repo,
			env: {},
			readFileState: new Map(),
			swarmSessionId: "conflict-test",
			spawnAgent: async (args) => {
				const workCwd = args.cwd ?? repo;
				if (args.description?.startsWith("Verify:")) {
					return observedFixtureEvidence(args.verificationScope, workCwd);
				}
				const isFirst = args.description?.includes("first");
				writeFileSync(join(workCwd, "shared.txt"), isFirst ? "first-edit\n" : "second-edit\n");
				await Bun.sleep(isFirst ? 10 : 60);
				return {
					content:
						'Updated shared.txt\nSVELKA_EVIDENCE: {"summary":"updated shared.txt","claims":[{"claim":"updated shared.txt","evidence":["shared.txt:1"]}],"verification":["write"],"uncertainties":[]}',
				};
			},
		};

		try {
			const started = await swarmStartTool.execute(
				{
					isolation: "worktree",
					tasks: [
						{ title: "Edit shared first", prompt: "edit shared.txt", success: "shared updated", readOnly: false },
						{ title: "Edit shared second", prompt: "edit shared.txt", success: "shared updated", readOnly: false },
					],
				},
				ctx,
			);
			expect(started.isError).not.toBe(true);
			const { runId } = JSON.parse(started.content);
			const status = await waitDone(ctx, runId);
			expect(status.status).toBe("failed");
			const failedTask = status.tasks.find((t) => t.status === "failed");
			expect(failedTask?.error).toContain("Worktree merge conflict");
			expect(failedTask?.error).toContain("preserved at");

			// Main repo working tree is NOT left mid-merge or with dirty tracked files
			expect(existsSync(join(repo, ".git", "MERGE_HEAD"))).toBe(false);
			expect(git(repo, ["status", "--porcelain", "--", ".", ":!.nakata", ":!.svelka"])).toBe("");
			// One conflicted swarm branch was preserved for manual resolution
			const preservedBranches = git(repo, ["branch", "--list", "swarm/*"]);
			expect(preservedBranches.length).toBeGreaterThan(0);
		} finally {
			await cancelSessionSwarms(ctx.cwd, ctx.swarmSessionId!);
		}
	});

	test("explicit isolation='worktree' fails closed in a non-git directory", async () => {
		const nonGit = makeTempDir("nakata-swarm-nongit-");
		const ctx: ToolContext = {
			cwd: nonGit,
			env: {},
			readFileState: new Map(),
			swarmSessionId: "nongit-test",
			spawnAgent: async () => ({ content: "unused" }),
		};
		const res = await swarmStartTool.execute(
			{
				isolation: "worktree",
				tasks: [
					{ title: "A", prompt: "a", success: "a", readOnly: false },
					{ title: "B", prompt: "b", success: "b", readOnly: false },
				],
			},
			ctx,
		);
		expect(res.isError).toBe(true);
		expect(res.content).toContain("git repository");
	});

	test("resolves worktrees via explicit cwd or unambiguous repo path in prompt from a non-git session cwd", async () => {
		const runtimeHome = makeTempDir("nakata-swarm-cwd-home-");
		process.env.NAKATA_RUNTIME_HOME = runtimeHome;
		process.env.SVELKA_RUNTIME_HOME = runtimeHome;

		const nonGitSession = makeTempDir("nakata-swarm-session-");
		const repo = initGitRepo();
		mkdirSync(join(repo, "web/node_modules/demo"), { recursive: true });
		writeFileSync(join(repo, "web/node_modules/demo/index.js"), "export const ok = 1;\n");
		writeFileSync(join(repo, ".gitignore"), "web/node_modules/\n");
		git(repo, ["add", ".gitignore"]);
		git(repo, ["commit", "-q", "-m", "ignore web node_modules"]);

		const ctx: ToolContext = {
			cwd: nonGitSession,
			env: {},
			readFileState: new Map(),
			swarmSessionId: "out-of-repo-session",
			spawnAgent: async (args) => {
				const workCwd = args.cwd ?? nonGitSession;
				if (args.description?.startsWith("Verify:")) {
					return observedFixtureEvidence(args.verificationScope, workCwd);
				}
				expect(lstatSync(join(workCwd, "web/node_modules")).isSymbolicLink()).toBe(true);
				const tag = args.description?.includes("alpha") ? "alpha" : "beta";
				writeFileSync(join(workCwd, `${tag}.txt`), `${tag}-ok\n`);
				return {
					content: `Wrote ${tag}.txt\nSVELKA_EVIDENCE: {"summary":"wrote ${tag}","claims":[{"claim":"wrote ${tag}.txt","evidence":["${tag}.txt:1"]}],"verification":["write"],"uncertainties":[]}`,
				};
			},
		};

		try {
			// Explicit cwd from non-git session
			const explicitRes = await swarmStartTool.execute(
				{
					cwd: repo,
					isolation: "worktree",
					tasks: [
						{ title: "Write alpha", prompt: "create alpha.txt", success: "alpha created", readOnly: false },
						{ title: "Write beta", prompt: "create beta.txt", success: "beta created", readOnly: false },
					],
				},
				ctx,
			);
			expect(explicitRes.isError).not.toBe(true);
			const explicitParsed = JSON.parse(explicitRes.content);
			expect(explicitParsed.isolation).toBe("worktree");
			expect(explicitParsed.cwd).toBe(repo);
			const explicitStatus = await waitDone(ctx, explicitParsed.runId);
			expect(explicitStatus.status).toBe("completed");
			expect(readFileSync(join(repo, "alpha.txt"), "utf8")).toBe("alpha-ok\n");
			expect(readFileSync(join(repo, "beta.txt"), "utf8")).toBe("beta-ok\n");

			// Inferred repo path from task prompts when session cwd is outside git
			const inferredRes = await swarmStartTool.execute(
				{
					isolation: "worktree",
					tasks: [
						{ title: "Write alpha 2", prompt: `Repo: ${repo}. Create alpha2.txt`, success: "alpha2 created", readOnly: false },
						{ title: "Write beta 2", prompt: `Repo: ${repo}. Create beta2.txt`, success: "beta2 created", readOnly: false },
					],
				},
				{
					...ctx,
					spawnAgent: async (args) => {
						const workCwd = args.cwd ?? nonGitSession;
						if (args.description?.startsWith("Verify:")) {
							return observedFixtureEvidence(args.verificationScope, workCwd);
						}
						const tag = args.description?.includes("alpha") ? "alpha2" : "beta2";
						writeFileSync(join(workCwd, `${tag}.txt`), `${tag}-ok\n`);
						return {
							content: `Wrote ${tag}.txt\nSVELKA_EVIDENCE: {"summary":"wrote ${tag}","claims":[{"claim":"wrote ${tag}.txt","evidence":["${tag}.txt:1"]}],"verification":["write"],"uncertainties":[]}`,
						};
					},
				},
			);
			expect(inferredRes.isError).not.toBe(true);
			const inferredParsed = JSON.parse(inferredRes.content);
			expect(inferredParsed.isolation).toBe("worktree");
			const inferredStatus = await waitDone(ctx, inferredParsed.runId);
			expect(inferredStatus.status).toBe("completed");
			expect(readFileSync(join(repo, "alpha2.txt"), "utf8")).toBe("alpha2-ok\n");
			expect(readFileSync(join(repo, "beta2.txt"), "utf8")).toBe("beta2-ok\n");
		} finally {
			await cancelSessionSwarms(ctx.cwd, ctx.swarmSessionId!);
		}
	});

	test("preserves uncommitted writer worktree edits on git branch when verifier fails and removes temp checkout", async () => {
		const runtimeHome = makeTempDir("nakata-swarm-preserve-home-");
		process.env.NAKATA_RUNTIME_HOME = runtimeHome;
		process.env.SVELKA_RUNTIME_HOME = runtimeHome;

		const repo = initGitRepo();
		const ctx: ToolContext = {
			cwd: repo,
			env: {},
			readFileState: new Map(),
			swarmSessionId: "preserve-on-verifier-fail",
			spawnAgent: async (args) => {
				const workCwd = args.cwd ?? repo;
				if (args.description?.startsWith("Verify:")) {
					return {
						content:
							'failed\nSVELKA_EVIDENCE: {"summary":"check failed","claims":[{"claim":"test failed","evidence":["err"]}],"verification":["test"],"uncertainties":[],"verdict":"fail"}',
					};
				}
				const idx = args.description?.includes("one") ? "one" : "two";
				writeFileSync(join(workCwd, `salvage-${idx}.txt`), `important-${idx}\n`);
				return {
					content: `Wrote salvage-${idx}.txt\nSVELKA_EVIDENCE: {"summary":"wrote salvage","claims":[{"claim":"wrote file","evidence":["salvage.txt:1"]}],"verification":["write"],"uncertainties":[]}`,
				};
			},
		};

		try {
			const started = await swarmStartTool.execute(
				{
					isolation: "worktree",
					tasks: [
						{ title: "Salvage one", prompt: "write salvage-one.txt", success: "written", readOnly: false },
						{ title: "Salvage two", prompt: "write salvage-two.txt", success: "written", readOnly: false },
					],
				},
				ctx,
			);
			expect(started.isError).not.toBe(true);
			const { runId } = JSON.parse(started.content);
			const status = await waitDone(ctx, runId);
			expect(status.status).toBe("failed");

			const failedVerifiers = status.tasks.filter((t) => t.status === "failed");
			expect(failedVerifiers.length).toBeGreaterThan(0);
			expect(failedVerifiers.some((t) => t.error?.includes("worktree preserved on branch swarm/"))).toBe(true);

			// Temporary worktree checkout directory removed (saves disk), but branches preserved in git
			const wtList = git(repo, ["worktree", "list"]);
			expect(wtList.split("\n")).toHaveLength(1);
			const branches = git(repo, ["branch", "--list", "swarm/*"]).split("\n").filter(Boolean);
			expect(branches.length).toBeGreaterThanOrEqual(1);
			const branchName = branches[0]!.replace(/^[*+\s]+/, "");
			const savedFile = git(repo, ["ls-tree", "-r", "--name-only", branchName]);
			expect(savedFile).toMatch(/salvage-(one|two)\.txt/);
		} finally {
			await cancelSessionSwarms(ctx.cwd, ctx.swarmSessionId!);
		}
	});
});
