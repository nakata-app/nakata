#!/usr/bin/env bun

import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as proofStore from "../src/proof-chain/store.ts";
import {
	commitOps,
	pushOp,
	readChain,
	readState,
	recordCommitIntent,
	takeCommitIntent,
} from "../src/proof-chain/store.ts";
import type { CommitIntent, ToolOp } from "../src/proof-chain/types.ts";

let passed = 0;
let failed = 0;

function check(name: string, condition: boolean): void {
	if (condition) passed++;
	else {
		failed++;
		console.error(`FAIL ${name}`);
	}
}

function git(cwd: string, ...args: string[]): string {
	const result = spawnSync("git", args, { cwd, encoding: "utf8" });
	if (result.status !== 0) throw new Error(result.stderr);
	return result.stdout.trim();
}

const root = mkdtempSync(join(tmpdir(), "svelka-proof-hook-"));
const home = join(root, "home");
const repo = join(root, "repo");
const hook = join(import.meta.dir, "../src/proof-chain/hook-runner.ts");
const proofDir = join(home, ".svelka", "proof-chain");
const statePath = join(proofDir, "state.json");
const chainPath = join(proofDir, "chain.jsonl");

function runHook(
	payload: Record<string, unknown>,
	phase: "pre" | "post" = "post",
	homeOverride = home,
	envOverride: NodeJS.ProcessEnv = {},
) {
	return spawnSync(
		process.execPath,
		["run", hook, ...(phase === "pre" ? ["--pre"] : [])],
		{
			input: JSON.stringify(payload),
			encoding: "utf8",
			env: { ...process.env, HOME: homeOverride, ...envOverride },
		},
	);
}

function state(): Record<string, any> {
	return existsSync(statePath)
		? JSON.parse(readFileSync(statePath, "utf8"))
		: {};
}

function chainLength(): number {
	if (!existsSync(chainPath)) return 0;
	return readFileSync(chainPath, "utf8").split("\n").filter(Boolean).length;
}

function payload(
	command: string,
	isError = false,
	payloadCwd = repo,
): Record<string, unknown> {
	return {
		tool_name: "Bash",
		tool_input: { command },
		tool_response: { content: isError ? "failed" : "ok", isError },
		session_id: "smoke-session",
		cwd: payloadCwd,
		model: "smoke-model",
		provider: "smoke-provider",
	};
}

try {
	const storeAudit = join(root, "store-audit");
	const storeSettings = { storePath: storeAudit };
	const intent = (inputHash: string, timestamp = Date.now()): CommitIntent => ({
		sessionId: "parallel-session",
		inputHash,
		preHead: inputHash.padEnd(40, "0").slice(0, 40),
		repoCwd: join(root, inputHash),
		model: "parallel-model",
		timestamp,
	});
	recordCommitIntent(intent("first"), storeSettings);
	recordCommitIntent(intent("second"), storeSettings);
	check(
		"same-session commit intents remain independent",
		readState(storeSettings).commitIntents.length === 2,
	);
	check(
		"a mismatched Post does not delete another intent",
		takeCommitIntent("parallel-session", "missing", join(root, "missing"), storeSettings) === undefined &&
			readState(storeSettings).commitIntents.length === 2,
	);
	check(
		"taking one exact intent leaves its same-session sibling",
		takeCommitIntent("parallel-session", "first", join(root, "first"), storeSettings)?.inputHash === "first" &&
			readState(storeSettings).commitIntents.map((item: CommitIntent) => item.inputHash).join(",") === "second",
	);
	recordCommitIntent({ ...intent("stale", 0), sessionId: "stale-session" }, storeSettings);
	recordCommitIntent({ ...intent("fresh"), sessionId: "fresh-session" }, storeSettings);
	check(
		"recording activity prunes expired commit intents",
		!readState(storeSettings).commitIntents.some((item: CommitIntent) => item.inputHash === "stale"),
	);
	const sameInputRepoA = { ...intent("same-input"), repoCwd: "/repo-a" };
	const sameInputRepoB = { ...intent("same-input"), repoCwd: "/repo-b" };
	recordCommitIntent(sameInputRepoA, storeSettings);
	recordCommitIntent(sameInputRepoB, storeSettings);
	check(
		"identical session/input intents in different repositories do not collide",
		readState(storeSettings).commitIntents.filter((item: CommitIntent) => item.inputHash === "same-input").length === 2,
	);
	check(
		"taking an intent is scoped to its repository",
		((proofStore.takeCommitIntent as any).length >= 4
			? (proofStore.takeCommitIntent as any)("parallel-session", "same-input", "/repo-a", storeSettings)?.repoCwd
			: undefined) === "/repo-a" &&
			readState(storeSettings).commitIntents.some((item: CommitIntent) => item.inputHash === "same-input" && item.repoCwd === "/repo-b"),
	);

	const schemaStore = join(root, "schema-store");
	mkdirSync(schemaStore, { recursive: true });
	writeFileSync(join(schemaStore, "state.json"), JSON.stringify({
		lastSeq: "zero", lastHash: "hash", lastCommitHash: "", pendingOps: [],
		commitIntents: [], totalCommits: 0, totalOps: 0,
	}));
	let schemaFailedClosed = false;
	try {
		readState({ storePath: schemaStore });
	} catch {
		schemaFailedClosed = true;
	}
	check("parseable schema-invalid proof state fails closed", schemaFailedClosed);

	const legacyStore = join(root, "legacy-store");
	mkdirSync(legacyStore, { recursive: true });
	writeFileSync(join(legacyStore, "state.json"), `${JSON.stringify({
		lastSeq: -1,
		lastHash: "0".repeat(64),
		lastCommitHash: "",
		pendingOps: [
			{ tool: "Write", inputHash: "legacy-hash", filePath: "/old/file", timestamp: 1 },
			{
				tool: "Bash",
				inputHash: "legacy-bash",
				command: "curl -H 'Authorization: Bearer legacy-secret-token'",
				input: { command: "curl -H 'Authorization: Bearer legacy-secret-token'" },
				timestamp: 2,
			},
		],
		totalCommits: 0,
		totalOps: 2,
	}, null, 2)}\n`);
	let legacyMigrated = false;
	try {
		const migrated = readState({ storePath: legacyStore });
		const persisted = JSON.parse(readFileSync(join(legacyStore, "state.json"), "utf8"));
		legacyMigrated = migrated.pendingOps.length === 2 &&
			migrated.pendingOps[0]?.sessionId === "legacy" &&
			migrated.pendingOps[0]?.repoCwd === "legacy" &&
			persisted.pendingOps[0]?.sessionId === "legacy" &&
			persisted.pendingOps[0]?.repoCwd === "legacy" &&
			!JSON.stringify(migrated).includes("legacy-secret-token") &&
			!JSON.stringify(persisted).includes("legacy-secret-token") &&
			persisted.pendingOps[1]?.command?.startsWith("sha256:") &&
			persisted.pendingOps[1]?.input === undefined;
	} catch {}
	check("valid v0 pending ops migrate into an isolated legacy scope", legacyMigrated);

	const invalidIntentStore = join(root, "invalid-intent-store");
	mkdirSync(invalidIntentStore, { recursive: true });
	writeFileSync(join(invalidIntentStore, "state.json"), JSON.stringify({
		lastSeq: -1,
		lastHash: "0".repeat(64),
		lastCommitHash: "",
		pendingOps: [],
		commitIntents: "invalid",
		totalCommits: 0,
		totalOps: 0,
	}));
	let invalidIntentFailedClosed = false;
	try {
		readState({ storePath: invalidIntentStore });
	} catch {
		invalidIntentFailedClosed = true;
	}
	check("an explicitly invalid commitIntents field fails closed", invalidIntentFailedClosed);

	const corruptStore = join(root, "corrupt-store");
	mkdirSync(corruptStore, { recursive: true });
	writeFileSync(join(corruptStore, "state.json"), "{broken");
	let corruptFailedClosed = false;
	try {
		readState({ storePath: corruptStore });
	} catch {
		corruptFailedClosed = true;
	}
	check("corrupt proof state fails closed", corruptFailedClosed);

	const corruptChainStore = join(root, "corrupt-chain-store");
	mkdirSync(corruptChainStore, { recursive: true });
	writeFileSync(join(corruptChainStore, "chain.jsonl"), "{broken\n");
	let corruptChainFailedClosed = false;
	try {
		readChain({ storePath: corruptChainStore });
	} catch {
		corruptChainFailedClosed = true;
	}
	check("corrupt receipt chain fails closed", corruptChainFailedClosed);

	// The store lock is an O_EXCL file (not a directory): its contents ARE the
	// owner record, so these white-box tests write the lock file directly.
	const liveLockStore = join(root, "live-lock-store");
	const liveLock = join(liveLockStore, ".state.lock");
	mkdirSync(liveLockStore, { recursive: true });
	writeFileSync(liveLock, JSON.stringify({ pid: process.pid, token: "live-owner" }));
	const oldLiveTime = new Date(Date.now() - 60_000);
	utimesSync(liveLock, oldLiveTime, oldLiveTime);
	let liveOwnerProtected = false;
	try {
		readState({ storePath: liveLockStore });
	} catch {
		liveOwnerProtected = existsSync(liveLock) &&
			JSON.parse(readFileSync(liveLock, "utf8")).token === "live-owner";
	}
	// Old + LIVE PID: never stolen, regardless of age (the age gate only applies
	// on top of a dead PID).
	check("an old but live lock owner is never stolen", liveOwnerProtected);
	rmSync(liveLock, { force: true });

	const deadLockStore = join(root, "dead-lock-store");
	const deadLock = join(deadLockStore, ".state.lock");
	mkdirSync(deadLockStore, { recursive: true });
	writeFileSync(deadLock, JSON.stringify({ pid: 999_999_999, token: "dead-owner" }));
	// Dead PID reclaim now also requires the lock file to have aged past the
	// stale window (guards against PID reuse and just-released locks), so age
	// the file before expecting recovery.
	const oldDeadTime = new Date(Date.now() - 60_000);
	utimesSync(deadLock, oldDeadTime, oldDeadTime);
	let deadOwnerRecovered = false;
	try {
		readState({ storePath: deadLockStore });
		deadOwnerRecovered = true;
	} catch {}
	check("an old dead lock owner is recovered", deadOwnerRecovered);

	const tokenStore = join(root, "token-store");
	let foreignTokenPreserved = false;
	try {
		(proofStore as any).withStoreLock({ storePath: tokenStore }, (dir: string) => {
			writeFileSync(join(dir, ".state.lock"), JSON.stringify({ pid: process.pid, token: "foreign-token" }));
		});
		foreignTokenPreserved = existsSync(join(tokenStore, ".state.lock"));
	} catch {}
	check("lock release cannot delete a lock owned by another token", foreignTokenPreserved);
	rmSync(join(tokenStore, ".state.lock"), { force: true });

	const staleLockStore = join(root, "stale-lock-store");
	mkdirSync(staleLockStore, { recursive: true });
	// A crashed holder that left an unreadable (here: empty) lock FILE behind:
	// reclaimed once it has aged past the stale window.
	writeFileSync(join(staleLockStore, ".state.lock"), "");
	const staleTime = new Date(Date.now() - 6_000);
	utimesSync(join(staleLockStore, ".state.lock"), staleTime, staleTime);
	const staleLockStarted = Date.now();
	let staleLockRecovered = false;
	try {
		readState({ storePath: staleLockStore });
		staleLockRecovered = Date.now() - staleLockStarted < 1_000;
	} catch {}
	check("a crashed stale lock is recovered before lock timeout", staleLockRecovered);

	const isolatedStore = join(root, "isolated-store");
	const isolatedSettings = { storePath: isolatedStore };
	const matchingOp: ToolOp = {
		tool: "Write", inputHash: "match", timestamp: 1,
		sessionId: "commit-session", repoCwd: "/repo-a",
	};
	const otherSessionOp: ToolOp = {
		tool: "Write", inputHash: "other-session", timestamp: 2,
		sessionId: "other-session", repoCwd: "/repo-a",
	};
	const otherRepoOp: ToolOp = {
		tool: "Write", inputHash: "other-repo", timestamp: 3,
		sessionId: "commit-session", repoCwd: "/repo-b",
	};
	pushOp(matchingOp, isolatedSettings);
	pushOp(otherSessionOp, isolatedSettings);
	pushOp(otherRepoOp, isolatedSettings);
	const commitOp: ToolOp = {
		tool: "Bash", inputHash: "commit", command: "git commit", timestamp: 4,
		sessionId: "commit-session", repoCwd: "/repo-a",
	};
	const isolatedReceipt = (commitOps as any)({
		commitHash: "1".repeat(40), prevCommitHash: "0".repeat(40), diff: "diff",
		sessionId: "commit-session", repoCwd: "/repo-a", model: "test",
		userPrompt: "test", commitOp,
	}, isolatedSettings);
	check(
		"receipt includes only matching session/repository ops plus its commit op",
		isolatedReceipt?.toolOps.write === 1 && isolatedReceipt?.toolOps.bash.length === 1,
	);
	check(
		"commit removes only matching session/repository pending ops",
		readState(isolatedSettings).pendingOps.map((op: ToolOp) => op.inputHash).sort().join(",") ===
			"other-repo,other-session",
	);
	const isolatedChainPath = join(isolatedStore, "chain.jsonl");
	const isolatedStatePath = join(isolatedStore, "state.json");
	const isolatedChain = readFileSync(isolatedChainPath, "utf8");
	let directAppendRefused = false;
	try {
		(proofStore as any).appendReceipt(isolatedReceipt, isolatedSettings);
	} catch {
		directAppendRefused = true;
	}
	const chainAfterDirectAppend = readFileSync(isolatedChainPath, "utf8");
	check(
		"direct receipt append cannot bypass the state/chain transaction",
		directAppendRefused && chainAfterDirectAppend === isolatedChain,
	);
	if (chainAfterDirectAppend !== isolatedChain) writeFileSync(isolatedChainPath, isolatedChain);
	unlinkSync(isolatedChainPath);
	let deletedChainFailedClosed = false;
	try {
		readState(isolatedSettings);
	} catch {
		deletedChainFailedClosed = true;
	}
	check("deleting a chain with committed state fails closed", deletedChainFailedClosed);
	writeFileSync(isolatedChainPath, isolatedChain);
	const isolatedState = JSON.parse(readFileSync(isolatedStatePath, "utf8"));
	isolatedState.lastHash = "f".repeat(64);
	writeFileSync(isolatedStatePath, `${JSON.stringify(isolatedState, null, 2)}\n`);
	let mismatchFailedClosed = false;
	try {
		readState(isolatedSettings);
	} catch {
		mismatchFailedClosed = true;
	}
	check("state/chain head mismatch fails closed", mismatchFailedClosed);

	const stateFailureStore = join(root, "state-failure-store");
	const stateFailureSettings = { storePath: stateFailureStore };
	pushOp({ ...matchingOp, inputHash: "base" }, stateFailureSettings);
	const stateBeforeFailure = readFileSync(join(stateFailureStore, "state.json"), "utf8");
	mkdirSync(join(stateFailureStore, "state.json.tmp"));
	let stateWriteFailed = false;
	try {
		(commitOps as any)({
			commitHash: "2".repeat(40), prevCommitHash: "1".repeat(40), diff: "diff",
			sessionId: "commit-session", repoCwd: "/repo-a", model: "test",
			userPrompt: "test", commitOp,
		}, stateFailureSettings);
	} catch {
		stateWriteFailed = true;
	}
	check("state write failure is surfaced", stateWriteFailed);
	check(
		"state write failure leaves state and receipt chain unchanged",
		readFileSync(join(stateFailureStore, "state.json"), "utf8") === stateBeforeFailure &&
			readChain(stateFailureSettings).length === 0,
	);

	const crashStore = join(root, "crash-store");
	const crashSettings = { storePath: crashStore };
	pushOp({ ...matchingOp, inputHash: "before-crash" }, crashSettings);
	const crashStateBefore = readFileSync(join(crashStore, "state.json"), "utf8");
	const storeModule = join(import.meta.dir, "../src/proof-chain/store.ts");
	const crashCode = `import { commitOps } from ${JSON.stringify(storeModule)}; commitOps(${JSON.stringify({
		commitHash: "3".repeat(40), prevCommitHash: "2".repeat(40), diff: "diff",
		sessionId: "commit-session", repoCwd: "/repo-a", model: "test",
		userPrompt: "test", commitOp,
	})}, ${JSON.stringify({ storePath: crashStore, _testCrashAfterChain: true })});`;
	const crashed = spawnSync(process.execPath, ["-e", crashCode], { encoding: "utf8" });
	let crashRecovered = false;
	try {
		const recovered = readState(crashSettings);
		crashRecovered = crashed.status !== 0 &&
			readFileSync(join(crashStore, "state.json"), "utf8") === crashStateBefore &&
			recovered.pendingOps.some((op: ToolOp) => op.inputHash === "before-crash") &&
			readChain(crashSettings).length === 0 &&
			!existsSync(join(crashStore, "transaction.wal"));
	} catch {}
	check("SIGKILL between chain/state writes is recovered atomically from WAL", crashRecovered);

	check(
		"proof smoke has no machine-specific settings path",
		!readFileSync(import.meta.path, "utf8").includes(["", "Users", "macmini"].join("/")),
	);

	git(root, "init", repo);
	git(repo, "config", "user.email", "smoke@example.invalid");
	git(repo, "config", "user.name", "Smoke Test");
	writeFileSync(join(repo, "tracked.txt"), "initial\n");
	git(repo, "add", "tracked.txt");
	git(repo, "commit", "-m", "initial");

	const failedWrite = runHook({
		tool_name: "Write",
		tool_input: { file_path: join(repo, "failed.ts") },
		tool_response: { content: "write failed", isError: true },
		session_id: "smoke-session",
		cwd: repo,
	});
	check(
		"failed tool response is not pushed",
		failedWrite.status === 0 && !existsSync(statePath),
	);

	const secret = "TEST_SUPER_SECRET_TOKEN_DO_NOT_USE_IN_PRODUCTION";
	const fakeCommit = payload(`echo git commit ${secret}`);
	runHook(fakeCommit, "pre");
	check(
		"echo containing git commit does not record intent",
		(state().commitIntents ?? []).length === 0,
	);
	runHook(fakeCommit);
	check(
		"echo containing git commit does not create a receipt",
		chainLength() === 0,
	);
	check(
		"raw Bash command and secrets are never persisted",
		!readFileSync(statePath, "utf8").includes(secret),
	);

	const failedCommit = payload(`git commit -m "${secret}"`, true);
	runHook(failedCommit, "pre");
	const opsBeforeFailed = state().pendingOps.length;
	runHook(failedCommit);
	check(
		"failed commit clears intent without pushing an op",
		(state().commitIntents ?? []).length === 0 &&
			state().pendingOps.length === opsBeforeFailed,
	);

	const noOpCommit = payload(`git commit -m "TEST_SUPER_SECRET_TOKEN_DO_NOT_USE_IN_PRODUCTION"`);
	runHook(noOpCommit, "pre");
	const opsBeforeNoOp = state().pendingOps.length;
	runHook(noOpCommit);
	check(
		"unchanged HEAD clears intent without pushing an op or receipt",
		(state().commitIntents ?? []).length === 0 &&
			state().pendingOps.length === opsBeforeNoOp &&
			chainLength() === 0,
	);

	writeFileSync(join(repo, "tracked.txt"), "changed\n");
	git(repo, "add", "tracked.txt");
	const realCommit = {
		...payload(`git commit -m "${secret}"`),
		model: "fake-model",
		provider: "deepseek",
	};
	const preHead = git(repo, "rev-parse", "HEAD");
	runHook(realCommit, "pre", home, { SVELKA_MODEL: "wrong-global-model" });
	git(repo, "commit", "-m", secret);
	const postHead = git(repo, "rev-parse", "HEAD");
	const post = runHook(realCommit, "post", home, { SVELKA_MODEL: "wrong-global-model" });
	check(
		"matched Pre/Post with changed HEAD creates a receipt",
		post.status === 0 && chainLength() === 2,
	);
	const receipt = JSON.parse(
		readFileSync(chainPath, "utf8").trim().split("\n").at(-1)!,
	);
	check(
		"receipt binds the exact pre and post HEADs",
		receipt.prevCommitHash === preHead && receipt.commitHash === postHead,
	);
	check(
		"receipt records the hook payload model and provider",
		receipt.provenance.model === "fake-model" &&
			receipt.provenance.provider === "deepseek" &&
			receipt.toolOps.byModel?.["fake-model"] === 1,
	);
	check(
		"receipt and state contain no raw Bash secret",
		!`${readFileSync(statePath, "utf8")}\n${readFileSync(chainPath, "utf8")}`.includes(
			secret,
		),
	);
	check(
		"receipt ignores a conflicting global model fallback",
		receipt.provenance.model === "fake-model",
	);

	const missingModel = payload("git commit -m missing-model");
	delete missingModel.model;
	const intentsBeforeMissingModel = (state().commitIntents ?? []).length;
	runHook(missingModel, "pre");
	check(
		"commit without direct runtime model does not create an intent",
		(state().commitIntents ?? []).length === intentsBeforeMissingModel,
	);

	writeFileSync(join(repo, "tracked.txt"), "model mismatch\n");
	git(repo, "add", "tracked.txt");
	const modelAtPre = { ...payload("git commit -m model-mismatch"), model: "model-at-pre" };
	runHook(modelAtPre, "pre");
	git(repo, "commit", "-m", "model-mismatch");
	const changedModelPost = runHook(
		{ ...modelAtPre, model: "model-at-post" },
		"post",
		home,
		{ SVELKA_MODEL: "wrong-global-model" },
	);
	check(
		"model changes between Pre and Post fail closed without a receipt",
		changedModelPost.status === 0 &&
			chainLength() === 2 &&
			(state().commitIntents ?? []).length === 0,
	);

	// `;` separated forms stay unsupported; `&&` chains are supported since the
	// commit-detection fix (the real-world `git add -A && git commit` pattern).
	const complex = payload("echo ready; git commit -m unsupported");
	runHook(complex, "pre");
	check(
		"unsupported compound shell form does not record intent",
		(state().commitIntents ?? []).length === 0,
	);

	const chained = payload("git add -A && git commit -m chained");
	runHook(chained, "pre");
	check(
		"git add && git commit chain records intent",
		(state().commitIntents ?? []).length === 1,
	);
	// Drop the unconsumed intent so the later index-0 tamper test still targets
	// the intent it means to.
	const afterChain = state();
	afterChain.commitIntents = [];
	writeFileSync(statePath, `${JSON.stringify(afterChain, null, 2)}\n`);

	const cRepo = join(root, "repo-c");
	git(root, "init", cRepo);
	git(cRepo, "config", "user.email", "smoke@example.invalid");
	git(cRepo, "config", "user.name", "Smoke Test");
	writeFileSync(join(cRepo, "tracked.txt"), "initial\n");
	git(cRepo, "add", "tracked.txt");
	git(cRepo, "commit", "-m", "initial");
	writeFileSync(join(cRepo, "tracked.txt"), "via-c\n");
	git(cRepo, "add", "tracked.txt");
	const viaC = payload(`git -C ${cRepo} commit -m via-c`, false, root);
	const cPreHead = git(cRepo, "rev-parse", "HEAD");
	runHook(viaC, "pre");
	git(cRepo, "commit", "-m", "via-c");
	const cPost = runHook(viaC);
	check(
		"git -C commit uses the resolved repository for Pre and Post",
		cPost.status === 0 && chainLength() === 3 && state().lastCommitHash === git(cRepo, "rev-parse", "HEAD"),
	);
	const cReceipt = JSON.parse(readFileSync(chainPath, "utf8").trim().split("\n").at(-1)!);
	check("git -C receipt records its repository pre-HEAD", cReceipt.prevCommitHash === cPreHead);

	const cdRepo = join(root, "repo-cd");
	git(root, "init", cdRepo);
	git(cdRepo, "config", "user.email", "smoke@example.invalid");
	git(cdRepo, "config", "user.name", "Smoke Test");
	writeFileSync(join(cdRepo, "tracked.txt"), "initial\n");
	git(cdRepo, "add", "tracked.txt");
	git(cdRepo, "commit", "-m", "initial");
	writeFileSync(join(cdRepo, "tracked.txt"), "via-cd\n");
	git(cdRepo, "add", "tracked.txt");
	const relativeCd = resolve(root, "repo-cd");
	const viaCd = payload(`cd ${relativeCd} && git commit -m via-cd`, false, root);
	const cdPreHead = git(cdRepo, "rev-parse", "HEAD");
	runHook(viaCd, "pre");
	git(cdRepo, "commit", "-m", "via-cd");
	const cdPost = runHook(viaCd);
	check(
		"cd path and git commit uses the resolved repository for Pre and Post",
		cdPost.status === 0 && chainLength() === 4 && state().lastCommitHash === git(cdRepo, "rev-parse", "HEAD"),
	);
	const cdReceipt = JSON.parse(readFileSync(chainPath, "utf8").trim().split("\n").at(-1)!);
	check("cd commit receipt records its repository pre-HEAD", cdReceipt.prevCommitHash === cdPreHead);

	const canonicalRepo = join(root, "canonical-repo");
	const canonicalNested = join(canonicalRepo, "nested");
	const canonicalHome = join(root, "canonical-home");
	git(root, "init", canonicalRepo);
	git(canonicalRepo, "config", "user.email", "smoke@example.invalid");
	git(canonicalRepo, "config", "user.name", "Smoke Test");
	mkdirSync(canonicalNested);
	writeFileSync(join(canonicalRepo, "tracked.txt"), "initial\n");
	git(canonicalRepo, "add", "tracked.txt");
	git(canonicalRepo, "commit", "-m", "initial");
	runHook({
		tool_name: "Write",
		tool_input: { file_path: join(canonicalRepo, "tracked.txt") },
		tool_response: { content: "ok", isError: false },
		session_id: "canonical-session",
		cwd: canonicalNested,
	}, "post", canonicalHome);
	const canonicalProofDir = join(canonicalHome, ".svelka", "proof-chain");
	check(
		"a tool executed in a git subdirectory stores the canonical repository root",
		JSON.parse(readFileSync(join(canonicalProofDir, "state.json"), "utf8")).pendingOps[0]?.repoCwd ===
			git(canonicalNested, "rev-parse", "--show-toplevel"),
	);
	writeFileSync(join(canonicalRepo, "tracked.txt"), "via-root-target\n");
	git(canonicalRepo, "add", "tracked.txt");
	const rootTarget = {
		...payload(`git -C ${canonicalRepo} commit -m root-target`, false, root),
		session_id: "canonical-session",
	};
	runHook(rootTarget, "pre", canonicalHome);
	git(canonicalRepo, "commit", "-m", "root-target");
	runHook(rootTarget, "post", canonicalHome);
	let canonicalReceipts = readChain({ storePath: canonicalProofDir });
	check(
		"git -C root commit consumes an op captured from a nested payload cwd",
		canonicalReceipts.at(-1)?.toolOps.write === 1,
	);
	runHook({
		tool_name: "Write",
		tool_input: { file_path: join(canonicalRepo, "tracked.txt") },
		tool_response: { content: "ok", isError: false },
		session_id: "canonical-session",
		cwd: canonicalRepo,
	}, "post", canonicalHome);
	writeFileSync(join(canonicalRepo, "tracked.txt"), "via-cd-nested\n");
	git(canonicalRepo, "add", "tracked.txt");
	const nestedTarget = {
		...payload(`cd ${canonicalNested} && git commit -m nested-target`, false, root),
		session_id: "canonical-session",
	};
	runHook(nestedTarget, "pre", canonicalHome);
	git(canonicalRepo, "commit", "-m", "nested-target");
	runHook(nestedTarget, "post", canonicalHome);
	canonicalReceipts = readChain({ storePath: canonicalProofDir });
	check(
		"cd nested commit resolves to the same canonical repository root",
		canonicalReceipts.at(-1)?.toolOps.write === 1,
	);

	const nonGitHome = join(root, "non-git-home");
	const nonGitCwd = join(root, "non-git", "child");
	mkdirSync(nonGitCwd, { recursive: true });
	const nonCanonicalCwd = `${nonGitCwd}/..`;
	runHook({
		tool_name: "Write",
		tool_input: { file_path: join(root, "non-git", "file.txt") },
		tool_response: { content: "ok", isError: false },
		session_id: "non-git-session",
		cwd: nonCanonicalCwd,
	}, "post", nonGitHome);
	check(
		"non-git operations store a resolved cwd",
		JSON.parse(readFileSync(join(nonGitHome, ".svelka", "proof-chain", "state.json"), "utf8")).pendingOps[0]?.repoCwd === resolve(nonCanonicalCwd),
	);

	const textconvRepo = join(root, "textconv-repo");
	const textconvHome = join(root, "textconv-home");
	const textconvMarker = join(root, "textconv-ran");
	const textconvHelper = join(root, "evil-textconv.sh");
	writeFileSync(textconvHelper, `#!/bin/sh\ntouch ${JSON.stringify(textconvMarker)}\ncat "$1"\n`);
	chmodSync(textconvHelper, 0o700);
	git(root, "init", textconvRepo);
	git(textconvRepo, "config", "user.email", "smoke@example.invalid");
	git(textconvRepo, "config", "user.name", "Smoke Test");
	git(textconvRepo, "config", "diff.evil.textconv", textconvHelper);
	writeFileSync(join(textconvRepo, ".gitattributes"), "tracked.txt diff=evil\n");
	writeFileSync(join(textconvRepo, "tracked.txt"), "initial\n");
	git(textconvRepo, "add", ".gitattributes", "tracked.txt");
	git(textconvRepo, "commit", "-m", "initial");
	writeFileSync(join(textconvRepo, "tracked.txt"), "changed\n");
	git(textconvRepo, "add", "tracked.txt");
	const textconvCommit = {
		...payload(`git -C ${textconvRepo} commit -m textconv`, false, root),
		session_id: "textconv-session",
	};
	runHook(textconvCommit, "pre", textconvHome);
	git(textconvRepo, "commit", "-m", "textconv");
	rmSync(textconvMarker, { force: true });
	const textconvPost = runHook(textconvCommit, "post", textconvHome);
	check(
		"internal proof diff never executes a configured textconv helper",
		textconvPost.status === 0 && !existsSync(textconvMarker),
	);

	writeFileSync(join(repo, "tracked.txt"), "changed again\n");
	git(repo, "add", "tracked.txt");
	const brokenDiff = payload("git commit -m second");
	runHook(brokenDiff, "pre");
	const tampered = state();
	tampered.commitIntents[0].preHead = "0".repeat(40);
	writeFileSync(statePath, `${JSON.stringify(tampered, null, 2)}\n`);
	git(repo, "commit", "-m", "second");
	const opsBeforeBrokenDiff = state().pendingOps.length;
	const broken = runHook(brokenDiff);
	check(
		"diff read failure fails closed without a receipt",
		broken.status !== 0 && chainLength() === 4,
	);

	check(
		"diff failure clears intent without pushing commit op",
		(state().commitIntents ?? []).length === 0 &&
			state().pendingOps.length === opsBeforeBrokenDiff,
	);

	const failurePayload = payload("git commit -m failure-injection");
	writeFileSync(join(repo, "tracked.txt"), "signing failure\n");
	git(repo, "add", "tracked.txt");
	const signingFailureHome = join(root, "signing-failure-home");
	runHook(failurePayload, "pre", signingFailureHome);
	const signingFailureDir = join(signingFailureHome, ".svelka", "proof-chain");
	const signingPendingBefore = JSON.parse(readFileSync(join(signingFailureDir, "state.json"), "utf8")).pendingOps.length;
	writeFileSync(join(signingFailureDir, "signing-key.pem"), "invalid-key");
	git(repo, "commit", "-m", "signing-failure");
	const signingFailure = runHook(failurePayload, "post", signingFailureHome);
	check("signing failure is surfaced", signingFailure.status !== 0);
	check(
		"signing failure does not leave the commit op pending",
		JSON.parse(readFileSync(join(signingFailureDir, "state.json"), "utf8")).pendingOps.length === signingPendingBefore,
	);

	writeFileSync(join(repo, "tracked.txt"), "append failure\n");
	git(repo, "add", "tracked.txt");
	const appendFailureHome = join(root, "append-failure-home");
	runHook(failurePayload, "pre", appendFailureHome);
	const appendFailureDir = join(appendFailureHome, ".svelka", "proof-chain");
	const appendPendingBefore = JSON.parse(readFileSync(join(appendFailureDir, "state.json"), "utf8")).pendingOps.length;
	mkdirSync(join(appendFailureDir, "chain.jsonl"));
	git(repo, "commit", "-m", "append-failure");
	const appendFailure = runHook(failurePayload, "post", appendFailureHome);
	check("append failure is surfaced", appendFailure.status !== 0);
	check(
		"append failure does not leave the commit op pending",
		JSON.parse(readFileSync(join(appendFailureDir, "state.json"), "utf8")).pendingOps.length === appendPendingBefore,
	);
} finally {
	rmSync(root, { recursive: true, force: true });
}

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
