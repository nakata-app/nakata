import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runHookCommand } from "../hooks/runner.ts";
import { createGenesis, verifyChain } from "./chain.ts";
import {
	commitOps,
	pushOp,
	readChain,
	readState,
	writeState,
} from "./store.ts";
import {
	DOMAIN,
	GENESIS_HASH,
	GENESIS_PREV,
	type CommitReceipt,
} from "./types.ts";

const HOOK = join(import.meta.dir, "hook-runner.ts");
const PRE_HEAD = "a".repeat(40);
const POST_HEAD = "b".repeat(40);

let root: string;
let settings: { storePath: string };
let chainFile: string;

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "gen051-proof-")));
	settings = { storePath: join(root, "store") };
	chainFile = join(settings.storePath, "chain.jsonl");
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function append(index = 1) {
	return commitOps(
		{
			commitHash: index.toString(16).repeat(40),
			prevCommitHash: PRE_HEAD,
			diff: "a file changed",
			sessionId: "proof-session",
			repoCwd: root,
			model: "oauth/model",
			provider: "oauth",
			userPrompt: "change a file",
			seed: 42,
			commitOp: {
				tool: "Bash",
				inputHash: "input",
				sessionId: "proof-session",
				repoCwd: root,
				command: "git commit",
				model: "oauth/model",
				timestamp: 1,
			},
		},
		settings,
	);
}

function savedChain(count = 2): CommitReceipt[] {
	for (let index = 1; index <= count; index++) append(index);
	return readChain(settings);
}

function lastReceipt(chain: CommitReceipt[]): CommitReceipt {
	const receipt = chain.at(-1);
	if (!receipt) throw new Error("missing test receipt");
	return receipt;
}

function rewriteChain(chain: CommitReceipt[]): void {
	writeFileSync(
		chainFile,
		chain.map((receipt) => JSON.stringify(receipt)).join("\n") + "\n",
	);
}

describe("proof chain verification", () => {
	test("appends and reloads signed receipts with a pinned signer and head", () => {
		const chain = savedChain();
		const head = lastReceipt(chain);
		expect(chain.map((receipt) => receipt.seq)).toEqual([0, 1, 2]);
		expect(chain.map((receipt) => receipt.prevProofHash)).toEqual([
			GENESIS_PREV,
			chain[0].hash,
			chain[1].hash,
		]);
		expect(
			chain.every((receipt) => receipt.hashVersion === 2 && receipt.signature),
		).toBe(true);
		expect(
			verifyChain(chain, head.signerKeyId, {
				seq: head.seq,
				proofHash: head.hash,
			}),
		).toEqual({
			valid: true,
			total: 3,
			verifiedCount: 3,
			headHash: head.hash,
		});
		expect(readState(settings).lastHash).toBe(head.hash);
	});

	const payloadMutations: [string, (receipt: CommitReceipt) => void][] = [
		[
			"previous commit",
			(receipt) => {
				receipt.prevCommitHash = POST_HEAD;
			},
		],
		[
			"session",
			(receipt) => {
				receipt.sessionId = "another session";
			},
		],
		[
			"provider",
			(receipt) => {
				receipt.provenance.provider = "another provider";
			},
		],
		[
			"reasoning hash",
			(receipt) => {
				receipt.provenance.reasoningHash = "inserted";
			},
		],
		[
			"seed",
			(receipt) => {
				receipt.provenance.seed = 43;
			},
		],
		[
			"tool summary",
			(receipt) => {
				receipt.toolOps.bash.push("another command");
			},
		],
	];
	for (const [name, mutate] of payloadMutations) {
		test(`rejects changed ${name}`, () => {
			const chain = savedChain(1);
			mutate(chain[1]);
			expect(verifyChain(chain)).toMatchObject({
				valid: false,
				reason: "hash_mismatch",
				brokenIndex: 1,
				failAt: 1,
				verifiedCount: 1,
				headHash: chain[0].hash,
			});
		});
	}

	test("rejects a broken proof link at the first invalid receipt", () => {
		const chain = savedChain();
		chain[2].prevProofHash = chain[0].hash;
		expect(verifyChain(chain)).toMatchObject({
			valid: false,
			reason: "broken_link",
			brokenIndex: 2,
			verifiedCount: 2,
			headHash: chain[1].hash,
		});
	});

	test("rejects deletion of a middle receipt", () => {
		const chain = savedChain();
		chain.splice(1, 1);
		expect(verifyChain(chain)).toMatchObject({
			valid: false,
			reason: "invalid_sequence",
			brokenIndex: 1,
			verifiedCount: 1,
		});
	});

	test("rejects duplicate sequence numbers even with intact links", () => {
		const chain = savedChain();
		chain[2].seq = chain[1].seq;
		expect(verifyChain(chain)).toMatchObject({
			reason: "invalid_sequence",
			brokenIndex: 2,
		});
	});

	test("rejects a descending sequence number", () => {
		const chain = savedChain();
		chain[2].seq = 0;
		expect(verifyChain(chain)).toMatchObject({
			reason: "invalid_sequence",
			brokenIndex: 2,
		});
	});

	test("rejects a changed receipt hash", () => {
		const chain = savedChain(1);
		chain[1].hash = "0".repeat(64);
		expect(verifyChain(chain)).toMatchObject({
			reason: "hash_mismatch",
			brokenIndex: 1,
		});
	});

	test("rejects tampered signature bytes", () => {
		const chain = savedChain(1);
		const signature = chain[1].signature ?? "";
		chain[1].signature =
			(signature.startsWith("A") ? "B" : "A") + signature.slice(1);
		expect(verifyChain(chain)).toMatchObject({
			reason: "invalid_signature",
			brokenIndex: 1,
		});
	});

	test("rejects a noncanonical encoding of a valid signature", () => {
		const chain = savedChain(1);
		chain[1].signature += "!";
		expect(verifyChain(chain)).toMatchObject({
			reason: "invalid_signature",
			brokenIndex: 1,
		});
	});

	test("rejects a partial signer envelope", () => {
		const chain = savedChain(1);
		delete chain[1].signerKeyId;
		expect(verifyChain(chain)).toMatchObject({
			reason: "partial_signature",
			brokenIndex: 1,
		});
	});

	test("rejects an otherwise intact signed receipt with its entire signer envelope stripped", () => {
		const chain = savedChain(1);
		for (const receipt of chain) {
			delete receipt.signature;
			delete receipt.signerPublicKey;
			delete receipt.signerKeyId;
		}
		expect(verifyChain(chain)).toMatchObject({
			valid: false,
			reason: "hash_mismatch",
			brokenIndex: 0,
			headHash: GENESIS_PREV,
		});
	});

	test("rejects a wholly unsigned chain when a signer was pinned", () => {
		const receipt = createGenesis("unsigned");
		expect(verifyChain([receipt]).valid).toBe(true);
		expect(verifyChain([receipt], "0".repeat(64))).toMatchObject({
			valid: false,
			reason: "unsigned_receipt",
		});
	});

	test("reports malformed receipt objects with structured diagnostics", () => {
		const chain = savedChain(1);
		const invalid = JSON.parse('{"toolOps":null}') as CommitReceipt;
		expect(verifyChain([chain[0], invalid])).toMatchObject({
			valid: false,
			reason: "malformed_receipt",
			brokenIndex: 1,
			verifiedCount: 1,
		});
	});

	test("detects a truncated tail against the independently retained original head", () => {
		const chain = savedChain();
		const anchor = { seq: chain[2].seq, proofHash: chain[2].hash };
		const truncated = chain.slice(0, -1);
		expect(verifyChain(truncated).valid).toBe(true);
		expect(verifyChain(truncated, { anchor })).toMatchObject({
			valid: false,
			reason: "anchor_mismatch",
			brokenIndex: 2,
			verifiedCount: 2,
			headHash: chain[1].hash,
		});
	});

	test("rejects a mismatched anchor hash or sequence", () => {
		const chain = savedChain(1);
		expect(verifyChain(chain, { anchor: "0".repeat(64) }).reason).toBe(
			"anchor_mismatch",
		);
		expect(
			verifyChain(chain, { anchor: { seq: 2, proofHash: chain[1].hash } })
				.reason,
		).toBe("anchor_mismatch");
	});

	test("loads legacy JSONL and appends a signed receipt without rewriting the legacy hash", () => {
		const digest = (value: string) =>
			createHash("sha256").update(value).digest("hex");
		const marker = digest(GENESIS_HASH);
		const legacy = {
			seq: 0,
			commitHash: GENESIS_HASH,
			prevCommitHash: "",
			prevProofHash: GENESIS_PREV,
			diffHash: marker,
			toolOpsHash: marker,
			toolOps: { write: 0, edit: 0, bash: [] },
			provenance: { model: "old", userPromptHash: marker },
			nonce: "abc",
			timestamp: 1,
			sessionId: "old-session",
			hash: digest(
				[
					DOMAIN,
					GENESIS_PREV,
					"0",
					GENESIS_HASH,
					marker,
					marker,
					"w=0,e=0,b=",
					"old",
					marker,
					"1",
					"abc",
				].join(":"),
			),
		};
		writeState(
			{
				...readState(settings),
				lastSeq: 0,
				lastHash: legacy.hash,
				lastCommitHash: GENESIS_HASH,
				totalCommits: 1,
			},
			settings,
		);
		writeFileSync(chainFile, JSON.stringify(legacy) + "\n");
		expect(
			readChain(settings).map((receipt) => JSON.stringify(receipt)),
		).toEqual([JSON.stringify(legacy)]);
		const receipt = append();
		expect(receipt?.prevProofHash).toBe(legacy.hash);
		expect(readChain(settings)[0].hash).toBe(legacy.hash);
		expect(verifyChain(readChain(settings), receipt?.signerKeyId).valid).toBe(
			true,
		);
	});
});

describe("proof store persistence", () => {
	test("rejects a corrupt JSONL tail with the physical line number", () => {
		savedChain(1);
		writeFileSync(chainFile, '{"seq":', { flag: "a" });
		expect(() => readChain(settings)).toThrow("invalid JSONL at line 3");
		expect(() => append(2)).toThrow("invalid JSONL at line 3");
	});

	test("rejects a blank JSONL record rather than skipping it", () => {
		const chain = savedChain(1);
		writeFileSync(
			chainFile,
			chain.map((receipt) => JSON.stringify(receipt)).join("\n \n") + "\n",
		);
		expect(() => readChain(settings)).toThrow("invalid JSONL at line 2");
	});

	test("reports schema corruption in syntactically valid JSONL", () => {
		savedChain(1);
		writeFileSync(chainFile, "null\n", { flag: "a" });
		expect(() => readChain(settings)).toThrow("index 2 (malformed_receipt)");
	});

	test("rejects a clean truncated file when the persisted state names the missing head", () => {
		const chain = savedChain();
		rewriteChain(chain.slice(0, -1));
		expect(() => readChain(settings)).toThrow("state/chain head mismatch");
	});

	test("refuses chain reads and commits through a symlink", () => {
		savedChain(1);
		const target = join(root, "external-chain");
		const original = readFileSync(chainFile, "utf8");
		writeFileSync(target, original);
		unlinkSync(chainFile);
		symlinkSync(target, chainFile);
		expect(() => readChain(settings)).toThrow("symlink refused");
		expect(() => append(2)).toThrow("symlink refused");
		expect(readFileSync(target, "utf8")).toBe(original);
	});

	test("refuses direct writes to a state symlink and leaves no new temp file", () => {
		const state = readState(settings);
		const target = join(root, "external-state");
		writeFileSync(target, "outside");
		symlinkSync(target, join(settings.storePath, "state.json"));
		expect(() => writeState(state, settings)).toThrow("symlink refused");
		expect(readFileSync(target, "utf8")).toBe("outside");
		expect(readdirSync(settings.storePath)).toEqual(["state.json"]);
	});

	test("refuses a dangling WAL symlink instead of initializing it", () => {
		readState(settings);
		const target = join(root, "not-created");
		symlinkSync(target, join(settings.storePath, "transaction.wal"));
		expect(() => readState(settings)).toThrow("symlink refused");
		expect(existsSync(target)).toBe(false);
	});

	test("refuses a symlink as the configured store directory", () => {
		const target = join(root, "external-directory");
		mkdirSync(target);
		symlinkSync(target, settings.storePath, "dir");
		expect(() => readChain(settings)).toThrow("symlink refused");
		expect(() => append()).toThrow("symlink refused");
		expect(readdirSync(target)).toEqual([]);
	});

	test("refuses a store path below a symlinked parent", () => {
		const target = join(root, "external-directory");
		const parent = join(root, "alias");
		mkdirSync(target);
		symlinkSync(target, parent, "dir");
		const nested = { storePath: join(parent, "store") };
		expect(() => readChain(nested)).toThrow("symlink refused");
		expect(() => writeState(readState(settings), nested)).toThrow(
			"symlink refused",
		);
		expect(readdirSync(target)).toEqual([]);
	});

	test("a planted temp symlink cannot redirect a write", () => {
		const state = readState(settings);
		const target = join(root, "external-staging");
		writeFileSync(target, "untouched");
		symlinkSync(target, join(settings.storePath, "state.json.tmp"));
		expect(() => writeState(state, settings)).toThrow();
		expect(readFileSync(target, "utf8")).toBe("untouched");
		expect(readChain(settings)).toEqual([]);
	});

	test("cleans interrupted staging before continuing with the committed chain", () => {
		const chain = savedChain(1);
		for (const file of [
			"state.json.tmp",
			"chain.jsonl.tmp",
			"transaction.wal.tmp",
			"signing-key.pem.tmp",
			"signing-key.pub.pem.tmp",
		]) {
			writeFileSync(join(settings.storePath, file), "partial staging");
		}
		expect(readChain(settings)).toEqual(chain);
		expect(
			readdirSync(settings.storePath).some((file) => file.endsWith(".tmp")),
		).toBe(false);
	});

	test("refuses signing-key symlinks without changing the target or appending a receipt", () => {
		readState(settings);
		const target = join(root, "external-key");
		writeFileSync(target, "untouched");
		symlinkSync(target, join(settings.storePath, "signing-key.pem"));
		expect(() => append()).toThrow();
		expect(readFileSync(target, "utf8")).toBe("untouched");
		expect(readChain(settings)).toEqual([]);
	});
});

describe("proof receipt hook", () => {
	let env: NodeJS.ProcessEnv;
	let hookSettings: { storePath: string };
	let payload: Record<string, unknown>;

	beforeEach(() => {
		const bin = join(root, "bin");
		const home = join(root, "home");
		mkdirSync(bin);
		mkdirSync(home);
		hookSettings = { storePath: join(home, ".svelka", "proof-chain") };
		env = {
			...process.env,
			PATH: `${bin}:${process.env.PATH ?? ""}`,
			HOME: home,
			FAKE_GIT_MODE: "",
			FAKE_HEAD: PRE_HEAD,
		};
		payload = {
			tool_name: "Bash",
			tool_input: { command: "git commit -m test" },
			tool_response: { isError: false },
			session_id: "hook-test",
			cwd: root,
			model: "oauth/model",
			provider: "oauth",
			seed: 73,
		};
		writeFileSync(
			join(bin, "git"),
			[
				"#!/bin/sh",
				'case "$1:$2" in',
				'  rev-parse:--show-toplevel) printf "%s\\n" "$PWD" ;;',
				'  rev-parse:HEAD) if [ "$FAKE_GIT_MODE" = malformed ]; then printf "broken\\n"; else printf "%s\\n" "$FAKE_HEAD"; fi ;;',
				"  diff:*)",
				'    case "$FAKE_GIT_MODE" in',
				'      nonzero) printf "private stderr\\n" >&2; exit 7 ;;',
				"      overflow) exec /bin/dd if=/dev/zero bs=1048576 count=9 2>/dev/null ;;",
				"      timeout) exec /bin/sleep 30 ;;",
				'      abort) kill -TERM "$$" ;;',
				'      *) printf "a change\\n" ;;',
				"    esac ;;",
				"  notes:*) exit 0 ;;",
				"  *) exit 128 ;;",
				"esac",
			].join("\n") + "\n",
			{ mode: 0o700 },
		);
	});

	function callHook(input = JSON.stringify(payload), pre = false, mode = "") {
		return spawnSync(process.execPath, [HOOK, ...(pre ? ["--pre"] : [])], {
			input,
			encoding: "utf8",
			cwd: root,
			timeout: 40_000,
			env: {
				...env,
				FAKE_GIT_MODE: mode,
				FAKE_HEAD: pre ? PRE_HEAD : POST_HEAD,
				// The battery runs this suite beside ~950 others; under that load a
				// plain rev-parse can pass the production 3s git budget and be
				// misclassified as git_timeout. The timeout fixture sleeps 30s, so
				// it keeps the default to still exercise the real budget.
				...(mode === "timeout" ? {} : { SVELKA_GIT_TIMEOUT_MS: "20000" }),
			},
		});
	}

	function provePreflight(): void {
		const result = callHook(undefined, true);
		expect(result.status).toBe(0);
		expect(result.stdout).toBe("");
		expect(readState(hookSettings).commitIntents).toHaveLength(1);
	}

	test("rejects malformed and non-object input without emitting a receipt", () => {
		for (const input of ["{", "null", "[]"]) {
			const result = callHook(input);
			expect(result.status).toBe(1);
			expect(result.stdout).toBe("");
			expect(result.stderr).toBe("proof-chain hook: malformed_payload\n");
		}
	});

	test("bounds the input event in bytes", () => {
		const result = callHook("x".repeat(8 * 1024 * 1024 + 1));
		expect(result.status).toBe(1);
		expect(result.stdout).toBe("");
		expect(result.stderr).toBe("proof-chain hook: input_limit\n");
	});

	test("rejects malformed Git HEAD output before recording an intent", () => {
		const result = callHook(undefined, true, "malformed");
		expect(result.status).toBe(1);
		expect(result.stdout).toBe("");
		expect(result.stderr).toBe(
			"proof-chain hook: malformed_git_output: HEAD\n",
		);
		expect(readState(hookSettings).commitIntents).toEqual([]);
	});

	const subprocessFailures = [
		["nonzero", "git_exit: diff (7)"],
		["overflow", "git_output_limit: diff"],
		["abort", "git_aborted: diff"],
		["timeout", "git_timeout: diff"],
	];
	for (const [mode, diagnostic] of subprocessFailures) {
		test(
			`classifies Git ${mode} and leaves commitments available`,
			() => {
				provePreflight();
				const commitments = [
					{ hash: "plan", sessionId: "hook-test", timestamp: 1 },
				];
				writeState({ ...readState(hookSettings), commitments }, hookSettings);
				const result = callHook(undefined, false, mode);
				expect(result.status).toBe(1);
				expect(result.stdout).toBe("");
				expect(result.stderr).toBe(`proof-chain hook: ${diagnostic}\n`);
				expect(readChain(hookSettings)).toEqual([]);
				expect(readState(hookSettings).commitIntents).toEqual([]);
				expect(readState(hookSettings).commitments).toEqual(commitments);
			},
			{ timeout: 10_000 },
		);
	}

	test("the caller can abort the proof hook with its existing AbortSignal", async () => {
		const controller = new AbortController();
		const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
		const running = runHookCommand(
			{ type: "command", command: `${quote(process.execPath)} ${quote(HOOK)}` },
			payload,
			{
				cwd: root,
				env: { HOME: env.HOME ?? "", PATH: env.PATH ?? "" },
				signal: controller.signal,
			},
		);
		controller.abort();
		expect(await running).toMatchObject({
			aborted: true,
			timedOut: false,
			exitCode: null,
			stdout: "",
		});
	});

	test("emits one receipt for one intent and signs the seed, plan, and provider", () => {
		provePreflight();
		const op = {
			tool: "Write",
			inputHash: "edit",
			sessionId: "hook-test",
			repoCwd: root,
			timestamp: 1,
		};
		pushOp(op, hookSettings);
		const commitments = [
			{ hash: "hook-plan", sessionId: "hook-test", timestamp: 1 },
			{ hash: "other-plan", sessionId: "other", timestamp: 1 },
		];
		writeState({ ...readState(hookSettings), commitments }, hookSettings);
		const result = callHook();
		expect(result.status).toBe(0);
		expect(JSON.parse(result.stdout)).toEqual({
			hookSpecificOutput: {
				additionalContext:
					"[proof #000001] ✓ bbbbbbb, 1 Write, git commit · unknown:1, oauth/model:1 ⚓",
			},
		});
		const chain = readChain(hookSettings);
		const receipt = lastReceipt(chain);
		expect(receipt.provenance).toMatchObject({
			provider: "oauth",
			seed: 73,
			commitments: ["hook-plan"],
		});
		expect(verifyChain(chain, receipt.signerKeyId).valid).toBe(true);
		expect(readState(hookSettings).commitments).toEqual([commitments[1]]);
		const replay = callHook();
		expect(replay.status).toBe(0);
		expect(replay.stdout).toBe("");
		expect(readChain(hookSettings)).toEqual(chain);
	});

	test("oversized label metadata yields bounded valid receipt JSON", () => {
		const model = '😀"'.repeat(10_000);
		payload.model = model;
		provePreflight();
		const result = callHook();
		expect(result.status).toBe(0);
		expect(Buffer.byteLength(result.stdout)).toBeLessThan(8 * 1024);
		expect(JSON.parse(result.stdout)).toEqual({
			hookSpecificOutput: { additionalContext: "[proof #000001] ✓ bbbbbbb ⚓" },
		});
		expect(lastReceipt(readChain(hookSettings)).provenance.model).toBe(model);
	});
});
