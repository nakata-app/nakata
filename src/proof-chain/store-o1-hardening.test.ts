import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	closeSync,
	constants,
	existsSync,
	mkdtempSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGenesis, verifyChain, verifyTipReceipt } from "./chain.ts";
import {
	commitOps,
	pushOp,
	readChain,
	readState,
	recordCommitIntent,
	resetChain,
	takeCommitIntent,
	takeSessionCommitments,
	writeState,
} from "./store.ts";
import { GENESIS_HASH, GENESIS_PREV, type CommitReceipt } from "./types.ts";

const PRE_HEAD = "a".repeat(40);

let root: string;
let storeDir: string;
let settings: { storePath: string };
let chainFile: string;
let stateFile: string;
let walFile: string;

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "proof-o1-hardening-")));
	storeDir = join(root, "store");
	settings = { storePath: storeDir };
	chainFile = join(storeDir, "chain.jsonl");
	stateFile = join(storeDir, "state.json");
	walFile = join(storeDir, "transaction.wal");
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function appendCommit(index: number, sessionId = "session-a"): CommitReceipt {
	const receipt = commitOps(
		{
			commitHash: index.toString(16).padStart(40, "0"),
			prevCommitHash: PRE_HEAD,
			diff: `diff for commit ${index}`,
			sessionId,
			repoCwd: root,
			model: "test-model",
			provider: "test-provider",
			userPrompt: `prompt ${index}`,
			commitOp: {
				tool: "Bash",
				inputHash: `commit-input-${index}`,
				sessionId,
				repoCwd: root,
				command: "git commit",
				model: "test-model",
				timestamp: index,
			},
		},
		settings,
	);
	if (!receipt) throw new Error("expected receipt");
	return receipt;
}

function buildChain(commits: number): CommitReceipt[] {
	for (let i = 1; i <= commits; i++) appendCommit(i);
	return readChain(settings);
}

function sampleOp(id: string) {
	return {
		tool: "Edit",
		inputHash: id,
		sessionId: "session-a",
		repoCwd: root,
		filePath: join(root, `${id}.ts`),
		model: "test-model",
		timestamp: Date.now(),
	};
}

describe("proof-chain O(1) stamp & append-only hardening", () => {
	test("appends commits in place (same inode) and keeps ChainState API clean", () => {
		appendCommit(1);
		const stat1 = statSync(chainFile, { bigint: true });
		for (let i = 2; i <= 10; i++) {
			pushOp(sampleOp(`op-${i}`), settings);
			appendCommit(i);
		}
		const stat10 = statSync(chainFile, { bigint: true });
		expect(stat10.ino).toBe(stat1.ino);
		expect(stat10.size).toBeGreaterThan(stat1.size);

		// Public ChainState never exposes internal _verifiedChainStamp.
		const publicState = readState(settings) as unknown as Record<
			string,
			unknown
		>;
		expect("_verifiedChainStamp" in publicState).toBe(false);

		// Persisted state.json carries the verified chain stamp for cross-process O(1).
		const persisted = JSON.parse(readFileSync(stateFile, "utf8"));
		expect(persisted._verifiedChainStamp).toMatchObject({
			ino: stat10.ino.toString(),
			size: Number(stat10.size),
			headSeq: 10,
			totalCommits: 11,
		});

		const chain = readChain(settings);
		expect(chain).toHaveLength(11);
		expect(verifyChain(chain, { requireSignedV2: true }).valid).toBe(true);
	});

	test("catches same-length in-place interior tamper on line 0 across all store ops", () => {
		buildChain(12);
		const raw = readFileSync(chainFile, "utf8");
		const needle = '"session-a"';
		const offset = Buffer.from(raw, "utf8").indexOf(needle);
		expect(offset).toBeGreaterThan(0);
		expect(offset).toBeLessThan(raw.indexOf("\n"));

		// Same-length in-place byte flip on line 0 (same inode, same size).
		const fd = openSync(chainFile, constants.O_RDWR | constants.O_NOFOLLOW);
		try {
			const replacement = Buffer.from('"session-X"', "utf8");
			expect(replacement.length).toBe(Buffer.byteLength(needle, "utf8"));
			writeSync(fd, replacement, 0, replacement.length, offset);
		} finally {
			closeSync(fd);
		}

		expect(() => readState(settings)).toThrow(
			"verification failed at index 0 (hash_mismatch)",
		);
		expect(() => pushOp(sampleOp("after-tamper"), settings)).toThrow(
			"verification failed at index 0 (hash_mismatch)",
		);
		expect(() =>
			recordCommitIntent(
				{
					sessionId: "session-a",
					inputHash: "ci",
					preHead: PRE_HEAD,
					repoCwd: root,
					model: "test-model",
					timestamp: Date.now(),
				},
				settings,
			),
		).toThrow("verification failed at index 0 (hash_mismatch)");
		expect(() =>
			takeCommitIntent("session-a", "ci", root, settings),
		).toThrow("verification failed at index 0 (hash_mismatch)");
		expect(() => appendCommit(13)).toThrow(
			"verification failed at index 0 (hash_mismatch)",
		);
		expect(() => readChain(settings)).toThrow(
			"verification failed at index 0 (hash_mismatch)",
		);
	});

	test("catches same-length interior tamper even when mtime is forged back via utimesSync", () => {
		buildChain(8);
		const origStat = statSync(chainFile);
		const lines = readFileSync(chainFile, "utf8").trimEnd().split("\n");
		const origLine2 = lines[2];
		const tamperedLine2 = origLine2.replace('"session-a"', '"session-Z"');
		expect(Buffer.byteLength(tamperedLine2)).toBe(Buffer.byteLength(origLine2));
		lines[2] = tamperedLine2;
		writeFileSync(chainFile, lines.join("\n") + "\n");
		// Forge atime/mtime back to the pre-tamper timestamp; ctimeNs still advances.
		utimesSync(chainFile, origStat.atime, origStat.mtime);

		expect(() => readState(settings)).toThrow(
			"verification failed at index 2 (hash_mismatch)",
		);
		expect(() => pushOp(sampleOp("forged-mtime"), settings)).toThrow(
			"verification failed at index 2 (hash_mismatch)",
		);
	});

	test("catches atomic replacement of chain.jsonl with same-size tampered copy (inode change)", () => {
		buildChain(6);
		const raw = readFileSync(chainFile, "utf8");
		const tampered = raw.replace('"session-a"', '"session-Q"');
		expect(Buffer.byteLength(tampered)).toBe(Buffer.byteLength(raw));
		const tmp = join(root, "tampered-chain.jsonl");
		writeFileSync(tmp, tampered);
		renameSync(tmp, chainFile);

		expect(() => readState(settings)).toThrow(
			"verification failed at index 0 (hash_mismatch)",
		);
		expect(() => appendCommit(7)).toThrow(
			"verification failed at index 0 (hash_mismatch)",
		);
	});

	test("catches size-changing interior tamper on a middle receipt", () => {
		buildChain(10);
		const lines = readFileSync(chainFile, "utf8").trimEnd().split("\n");
		const parsed = JSON.parse(lines[5]) as CommitReceipt;
		parsed.sessionId = "tampered-longer-session-id";
		lines[5] = JSON.stringify(parsed);
		writeFileSync(chainFile, lines.join("\n") + "\n");

		expect(() => readState(settings)).toThrow(
			"verification failed at index 5 (hash_mismatch)",
		);
		expect(() => pushOp(sampleOp("size-change"), settings)).toThrow(
			"verification failed at index 5 (hash_mismatch)",
		);
	});

	test("handles malformed or stripped _verifiedChainStamp gracefully and never trusts forged state", () => {
		buildChain(5);

		// Malformed stamp is ignored -> falls back to full verify -> succeeds on valid chain.
		const rawState = JSON.parse(readFileSync(stateFile, "utf8"));
		rawState._verifiedChainStamp = { size: -1, bad: true };
		writeFileSync(stateFile, JSON.stringify(rawState, null, 2) + "\n");
		expect(readState(settings).lastSeq).toBe(5);

		// Tampered lastHash in state.json fails closed even if stamp is forged to match lastHash.
		const forged = JSON.parse(readFileSync(stateFile, "utf8"));
		forged.lastHash = "f".repeat(64);
		if (forged._verifiedChainStamp) {
			forged._verifiedChainStamp.headHash = "f".repeat(64);
		}
		writeFileSync(stateFile, JSON.stringify(forged, null, 2) + "\n");
		expect(() => readState(settings)).toThrow("state/chain head mismatch");
	});

	test("recovers cleanly from a partial torn mid-append crash using V2 WAL truncation", () => {
		buildChain(8);
		const origStateRaw = readFileSync(stateFile, "utf8");
		const origChainRaw = readFileSync(chainFile, "utf8");
		const origChainSize = Buffer.byteLength(origChainRaw, "utf8");

		// Simulate crash mid-append: V2 WAL present + partial truncated JSON line appended.
		writeFileSync(
			walFile,
			JSON.stringify({
				version: 2,
				originalState: { existed: true, content: origStateRaw },
				chainExisted: true,
				originalChainSize: origChainSize,
			}) + "\n",
		);
		writeFileSync(chainFile, '{"seq":9,"commitHash":"torn-half-line', {
			flag: "a",
		});

		const recovered = readState(settings);
		expect(recovered.lastSeq).toBe(8);
		expect(existsSync(walFile)).toBe(false);
		expect(readFileSync(chainFile, "utf8")).toBe(origChainRaw);
		expect(readFileSync(stateFile, "utf8")).toBe(origStateRaw);
		expect(
			verifyChain(readChain(settings), { requireSignedV2: true }).valid,
		).toBe(true);

		// Subsequent commit appends cleanly after recovery.
		const next = appendCommit(9);
		expect(next.seq).toBe(9);
		expect(
			verifyChain(readChain(settings), { requireSignedV2: true }).valid,
		).toBe(true);
	});

	test("recovers atomically from real SIGKILL mid-transaction on a non-empty chain", () => {
		buildChain(6);
		pushOp(sampleOp("keep-me"), settings);
		const origStateRaw = readFileSync(stateFile, "utf8");
		const origChainRaw = readFileSync(chainFile, "utf8");

		const storeModule = join(import.meta.dir, "store.ts");
		const crashCode = `import { commitOps } from ${JSON.stringify(storeModule)};
commitOps({
  commitHash: "e".repeat(40),
  prevCommitHash: ${JSON.stringify(PRE_HEAD)},
  diff: "crash diff",
  sessionId: "session-a",
  repoCwd: ${JSON.stringify(root)},
  model: "test-model",
  userPrompt: "crash test",
}, ${JSON.stringify({ storePath: storeDir, _testCrashAfterChain: true })});`;
		const child = spawnSync(process.execPath, ["-e", crashCode], {
			encoding: "utf8",
		});
		expect(child.status).not.toBe(0);
		expect(existsSync(walFile)).toBe(true);

		const recovered = readState(settings);
		expect(recovered.lastSeq).toBe(6);
		expect(recovered.pendingOps.some((op) => op.inputHash === "keep-me")).toBe(
			true,
		);
		expect(existsSync(walFile)).toBe(false);
		expect(readFileSync(chainFile, "utf8")).toBe(origChainRaw);
		expect(readFileSync(stateFile, "utf8")).toBe(origStateRaw);
		expect(
			verifyChain(readChain(settings), { requireSignedV2: true }).valid,
		).toBe(true);
	});

	test("retains backward compatibility for V1 WAL rollback and fails closed on corrupt WAL", () => {
		buildChain(3);
		const origStateRaw = readFileSync(stateFile, "utf8");
		const origChainRaw = readFileSync(chainFile, "utf8");

		// Legacy V1 WAL with full originalChain snapshot.
		writeFileSync(
			walFile,
			JSON.stringify({
				version: 1,
				originalState: { existed: true, content: origStateRaw },
				originalChain: { existed: true, content: origChainRaw },
			}) + "\n",
		);
		writeFileSync(chainFile, "corrupted-by-crash\n", { flag: "a" });
		expect(readState(settings).lastSeq).toBe(3);
		expect(readFileSync(chainFile, "utf8")).toBe(origChainRaw);
		expect(existsSync(walFile)).toBe(false);

		// V2 WAL fails closed if chain is unexpectedly shorter than originalChainSize.
		writeFileSync(
			walFile,
			JSON.stringify({
				version: 2,
				originalState: { existed: true, content: origStateRaw },
				chainExisted: true,
				originalChainSize: Buffer.byteLength(origChainRaw, "utf8") + 100,
			}) + "\n",
		);
		expect(() => readState(settings)).toThrow("shorter than WAL size");
		rmSync(walFile, { force: true });

		// Corrupt WAL version fails closed.
		writeFileSync(walFile, JSON.stringify({ version: 99 }) + "\n");
		expect(() => readState(settings)).toThrow("transaction recovery failed");
		rmSync(walFile, { force: true });
	});

	test("handles legacy state.json without stamp and chain.jsonl without trailing newline", () => {
		buildChain(5);

		// Strip _verifiedChainStamp (legacy state.json) and trailing newline from chain.jsonl.
		const legacyState = JSON.parse(readFileSync(stateFile, "utf8"));
		delete legacyState._verifiedChainStamp;
		const legacyStateRaw = JSON.stringify(legacyState, null, 2) + "\n";
		writeFileSync(stateFile, legacyStateRaw);
		const noNewlineChain = readFileSync(chainFile, "utf8").trimEnd();
		writeFileSync(chainFile, noNewlineChain);

		// Pure readState succeeds without mutating state.json.
		expect(readState(settings).lastSeq).toBe(5);
		expect(readFileSync(stateFile, "utf8")).toBe(legacyStateRaw);

		// Next pushOp backfills _verifiedChainStamp seamlessly.
		pushOp(sampleOp("after-legacy"), settings);
		const backfilled = JSON.parse(readFileSync(stateFile, "utf8"));
		expect(backfilled._verifiedChainStamp).toBeDefined();

		// Next commitOps inserts the missing newline cleanly before appending.
		const next = appendCommit(6);
		expect(next.seq).toBe(6);
		const chain = readChain(settings);
		expect(chain).toHaveLength(7);
		expect(verifyChain(chain, { requireSignedV2: true }).valid).toBe(true);
	});

	test("takeSessionCommitments and writeState preserve consistency and resetChain clears cache", () => {
		buildChain(3);
		writeState(
			{
				...readState(settings),
				commitments: [
					{ hash: "c1", sessionId: "session-a", timestamp: 1 },
					{ hash: "c2", sessionId: "session-b", timestamp: 2 },
				],
			},
			settings,
		);
		expect(takeSessionCommitments("session-a", settings)).toEqual(["c1"]);
		expect(readState(settings).commitments).toEqual([
			{ hash: "c2", sessionId: "session-b", timestamp: 2 },
		]);

		resetChain(settings);
		expect(readState(settings).lastSeq).toBe(-1);
		expect(readChain(settings)).toEqual([]);
	});

	test("verifyTipReceipt enforces every cryptographic and structural invariant", () => {
		const chain = buildChain(2);
		const tip = chain[2];
		expect(
			verifyTipReceipt(tip, {
				expectedSeq: tip.seq,
				expectedHash: tip.hash,
				expectedCommitHash: tip.commitHash,
				expectedSignerKeyId: tip.signerKeyId,
				requireSignedV2: true,
			}).valid,
		).toBe(true);

		expect(
			verifyTipReceipt(null, {
				expectedSeq: 2,
				expectedHash: tip.hash,
				expectedCommitHash: tip.commitHash,
			}).reason,
		).toBe("malformed_receipt");

		expect(
			verifyTipReceipt(tip, {
				expectedSeq: 3,
				expectedHash: tip.hash,
				expectedCommitHash: tip.commitHash,
			}).reason,
		).toBe("invalid_sequence");

		expect(
			verifyTipReceipt(tip, {
				expectedSeq: 2,
				expectedHash: tip.hash,
				expectedCommitHash: "0".repeat(40),
			}).reason,
		).toBe("anchor_mismatch");

		expect(
			verifyTipReceipt(tip, {
				expectedSeq: 2,
				expectedHash: "0".repeat(64),
				expectedCommitHash: tip.commitHash,
			}).reason,
		).toBe("anchor_mismatch");

		expect(
			verifyTipReceipt(tip, {
				expectedSeq: 2,
				expectedHash: tip.hash,
				expectedCommitHash: tip.commitHash,
				expectedSignerKeyId: "0".repeat(64),
			}).reason,
		).toBe("signer_mismatch");

		const badSig: CommitReceipt = {
			...tip,
			signature:
				(tip.signature?.startsWith("A") ? "B" : "A") +
				(tip.signature?.slice(1) ?? ""),
		};
		expect(
			verifyTipReceipt(badSig, {
				expectedSeq: 2,
				expectedHash: tip.hash,
				expectedCommitHash: tip.commitHash,
			}).reason,
		).toBe("invalid_signature");

		const partialSig: CommitReceipt = { ...tip };
		delete partialSig.signerKeyId;
		expect(
			verifyTipReceipt(partialSig, {
				expectedSeq: 2,
				expectedHash: tip.hash,
				expectedCommitHash: tip.commitHash,
			}).reason,
		).toBe("partial_signature");

		const unsignedGenesis = createGenesis("s");
		expect(
			verifyTipReceipt(unsignedGenesis, {
				expectedSeq: 0,
				expectedHash: unsignedGenesis.hash,
				expectedCommitHash: GENESIS_HASH,
				requireSignedV2: true,
			}).reason,
		).toBe("unsigned_receipt");

		expect(
			verifyTipReceipt(unsignedGenesis, {
				expectedSeq: 0,
				expectedHash: unsignedGenesis.hash,
				expectedCommitHash: GENESIS_HASH,
				requireSignedV2: false,
			}).valid,
		).toBe(true);

		const badGenesisLink: CommitReceipt = {
			...unsignedGenesis,
			prevProofHash: "1".repeat(64),
		};
		expect(
			verifyTipReceipt(badGenesisLink, {
				expectedSeq: 0,
				expectedHash: badGenesisLink.hash,
				expectedCommitHash: GENESIS_HASH,
			}).reason,
		).toBe("broken_link");

		const badGenesisCommit: CommitReceipt = {
			...unsignedGenesis,
			commitHash: "not-genesis",
		};
		expect(
			verifyTipReceipt(badGenesisCommit, {
				expectedSeq: 0,
				expectedHash: badGenesisCommit.hash,
				expectedCommitHash: "not-genesis",
			}).reason,
		).toBe("invalid_genesis");
		expect(GENESIS_PREV).toHaveLength(64);
	});

	test("cross-process O(1) coherence: fresh subprocesses append and verify seamlessly", () => {
		buildChain(20);
		const statBefore = statSync(chainFile, { bigint: true });
		const storeModule = join(import.meta.dir, "store.ts");

		// Fresh child process reads state, pushes ops, records/takes intent, commits #21.
		const childCode = `import { commitOps, pushOp, readState, recordCommitIntent, takeCommitIntent } from ${JSON.stringify(storeModule)};
const settings = { storePath: ${JSON.stringify(storeDir)} };
const st = readState(settings);
if (st.lastSeq !== 20) throw new Error("unexpected seq " + st.lastSeq);
for (let i = 0; i < 5; i++) {
  pushOp({ tool: "Write", inputHash: "child-" + i, sessionId: "child-s", repoCwd: ${JSON.stringify(root)}, model: "m", timestamp: i }, settings);
}
recordCommitIntent({ sessionId: "child-s", inputHash: "ci", preHead: ${JSON.stringify(PRE_HEAD)}, repoCwd: ${JSON.stringify(root)}, model: "m", timestamp: Date.now() }, settings);
const taken = takeCommitIntent("child-s", "ci", ${JSON.stringify(root)}, settings);
if (!taken) throw new Error("missing intent");
const r = commitOps({ commitHash: "c".repeat(40), prevCommitHash: ${JSON.stringify(PRE_HEAD)}, diff: "child diff", sessionId: "child-s", repoCwd: ${JSON.stringify(root)}, model: "m", userPrompt: "p" }, settings);
if (!r || r.seq !== 21 || r.toolOps.write !== 5) throw new Error("bad receipt");
`;
		const res = spawnSync(process.execPath, ["-e", childCode], {
			encoding: "utf8",
		});
		expect(res.status).toBe(0);
		expect(res.stderr).toBe("");

		const statAfter = statSync(chainFile, { bigint: true });
		expect(statAfter.ino).toBe(statBefore.ino);
		expect(readState(settings).lastSeq).toBe(21);
		const fullChain = readChain(settings);
		expect(fullChain).toHaveLength(22);
		expect(verifyChain(fullChain, { requireSignedV2: true }).valid).toBe(true);
	});
});
