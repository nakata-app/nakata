// Svelka Proof Chain, store.
// Manages chain.jsonl, state.json, and crash recovery under one process-safe lock.

import {
	constants,
	closeSync,
	fchmodSync,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, parse, resolve, sep } from "node:path";
import type {
	ChainState,
	CommitIntent,
	CommitReceipt,
	ProofChainSettings,
	ToolOp,
} from "./types.ts";
import { createCommitReceipt, createGenesis, verifyChain } from "./chain.ts";
import { GENESIS_PREV } from "./types.ts";
import {
	PROOF_KEY_FILES,
	loadOrCreateProofIdentity,
	signReceipt,
} from "./signing.ts";

const LOCK_WAIT_MS = 5_000;
const LOCK_OWNERLESS_STALE_MS = 4_000;
export const COMMIT_INTENT_TTL_MS = 10 * 60_000;

interface LockOwner {
	pid: number;
	token: string;
}

interface FileSnapshot {
	existed: boolean;
	content: string;
}

interface TransactionWal {
	version: 1;
	originalState: FileSnapshot;
	originalChain: FileSnapshot;
}

function defaultStorePath(): string {
	return join(homedir(), ".svelka", "proof-chain");
}

function resolveDir(settings?: ProofChainSettings): string {
	if (settings?.storePath) {
		let path = settings.storePath;
		if (path.startsWith("~/")) path = join(homedir(), path.slice(2));
		return path;
	}
	return defaultStorePath();
}

function resolveStoreDirectory(path: string): string {
	const absolute = resolve(path);
	const { root } = parse(absolute);
	let dir = root;
	for (const part of absolute.slice(root.length).split(sep).filter(Boolean)) {
		const entry = join(dir, part);
		dir = entry;
		if (!lstatSync(entry, { throwIfNoEntry: false })?.isSymbolicLink())
			continue;
		// macOS exposes its system temporary directories through these root aliases.
		if (
			process.platform === "darwin" &&
			(entry === "/var" || entry === "/tmp") &&
			realpathSync(entry) === `/private${entry}`
		) {
			dir = `/private${entry}`;
			continue;
		}
		throw new Error(`proof-chain symlink refused: ${entry}`);
	}
	return dir;
}

function chainPath(dir: string): string {
	return join(dir, "chain.jsonl");
}

function statePath(dir: string): string {
	return join(dir, "state.json");
}

function walPath(dir: string): string {
	return join(dir, "transaction.wal");
}

function token(): string {
	return randomBytes(16).toString("hex");
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readLockOwner(lock: string): LockOwner | undefined {
	const raw = readRegularFile(lock);
	if (raw === undefined) return undefined;
	try {
		const parsed = JSON.parse(raw);
		if (
			!isObject(parsed) ||
			typeof parsed.pid !== "number" ||
			!Number.isSafeInteger(parsed.pid) ||
			parsed.pid <= 0 ||
			typeof parsed.token !== "string"
		)
			return undefined;
		return { pid: parsed.pid, token: parsed.token };
	} catch {
		return undefined;
	}
}

function pidIsAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

function regularStat(path: string) {
	const entry = lstatSync(path, { throwIfNoEntry: false });
	if (entry?.isSymbolicLink())
		throw new Error(`proof-chain symlink refused: ${path}`);
	if (entry && !entry.isFile())
		throw new Error(`proof-chain path is not a file: ${path}`);
	return entry;
}

function readRegularFile(path: string): string | undefined {
	let fd: number;
	try {
		fd = openSync(
			path,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return undefined;
		if (code === "ELOOP")
			throw new Error(`proof-chain symlink refused: ${path}`);
		throw error;
	}
	try {
		if (!fstatSync(fd).isFile())
			throw new Error(`proof-chain path is not a file: ${path}`);
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
			readFileSync(fd),
		);
	} finally {
		closeSync(fd);
	}
}

function openDirectory(dir: string): number {
	try {
		return openSync(
			dir,
			constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
		);
	} catch (error) {
		if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) {
			throw new Error(`proof-chain symlink refused: ${dir}`);
		}
		throw error;
	}
}

function syncDirectory(dir: string): void {
	const fd = openDirectory(dir);
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

function removeRegularFile(path: string): void {
	if (regularStat(path)) unlinkSync(path);
}

function writeAtomic(path: string, content: string): void {
	regularStat(path);
	const tmp = `${path}.tmp`;
	const fd = openSync(tmp, "wx", 0o600);
	try {
		try {
			writeFileSync(fd, content, "utf8");
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		regularStat(path);
		renameSync(tmp, path);
		syncDirectory(dirname(path));
	} finally {
		removeRegularFile(tmp);
	}
}

function snapshotFile(path: string): FileSnapshot {
	const content = readRegularFile(path);
	return { existed: content !== undefined, content: content ?? "" };
}

function restoreFile(path: string, snapshot: FileSnapshot): void {
	if (snapshot.existed) writeAtomic(path, snapshot.content);
	else removeRegularFile(path);
}

function parseWal(raw: string): TransactionWal {
	const parsed = JSON.parse(raw);
	const validSnapshot = (value: unknown): value is FileSnapshot =>
		isObject(value) &&
		typeof value.existed === "boolean" &&
		typeof value.content === "string";
	if (
		!isObject(parsed) ||
		parsed.version !== 1 ||
		!validSnapshot(parsed.originalState) ||
		!validSnapshot(parsed.originalChain)
	) {
		throw new Error("proof-chain transaction WAL is corrupt");
	}
	return parsed as unknown as TransactionWal;
}

function rollbackWalUnlocked(dir: string, wal: TransactionWal): void {
	// Check both destinations before restoring either one.
	regularStat(statePath(dir));
	regularStat(chainPath(dir));
	restoreFile(statePath(dir), wal.originalState);
	restoreFile(chainPath(dir), wal.originalChain);
}

function recoverTransactionUnlocked(dir: string): void {
	const path = walPath(dir);
	const raw = readRegularFile(path);
	const targets = [
		statePath(dir),
		chainPath(dir),
		path,
		...PROOF_KEY_FILES.map((name) => join(dir, name)),
	];
	if (raw !== undefined) {
		let wal: TransactionWal;
		try {
			wal = parseWal(raw);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			throw new Error(`proof-chain transaction recovery failed: ${message}`);
		}
		for (const target of targets) removeRegularFile(`${target}.tmp`);
		rollbackWalUnlocked(dir, wal);
		unlinkSync(path);
		syncDirectory(dir);
		return;
	}
	// With no WAL, a regular temp file can only be staging left by an interrupted writer.
	for (const target of targets) {
		const tmp = `${target}.tmp`;
		if (lstatSync(tmp, { throwIfNoEntry: false })?.isFile()) unlinkSync(tmp);
	}
}

export function withStoreLock<T>(
	settings: ProofChainSettings | undefined,
	operation: (dir: string) => T,
): T {
	const dir = resolveStoreDirectory(resolveDir(settings));
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const directory = openDirectory(dir);
	try {
		fchmodSync(directory, 0o700);
	} finally {
		closeSync(directory);
	}
	const lock = join(dir, ".state.lock");
	const owner: LockOwner = { pid: process.pid, token: token() };
	const deadline = Date.now() + LOCK_WAIT_MS;

	while (true) {
		try {
			// O_EXCL (openSync flag "wx") is the atomic mutex: creating the lock
			// file and publishing ownership happen in a SINGLE kernel call, so there
			// is no mkdir->owner-write window a racer could observe or steal. Exactly
			// one racer creates the file; everyone else gets EEXIST.
			const fd = openSync(lock, "wx", 0o600);
			try {
				writeFileSync(fd, JSON.stringify(owner) + "\n", "utf8");
				fsyncSync(fd);
			} catch (error) {
				unlinkSync(lock);
				throw error;
			} finally {
				closeSync(fd);
			}
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			// The file already exists. Reclaim it only if we can prove it is
			// abandoned: its owner PID is dead, OR the file is older than the stale
			// window (a crash that never released, or an owner record we cannot
			// read). A live owner is never stolen. Because the file is written
			// atomically, there is no young-and-empty window to misjudge.
			const currentOwner = readLockOwner(lock);
			let recover = false;
			try {
				const entry = regularStat(lock);
				const ageMs = entry ? Date.now() - entry.mtimeMs : 0;
				if (currentOwner) {
					// A dead owner is only reclaimed once its lock file has also aged
					// past the stale window. Without the age gate, PID reuse (a
					// short-lived holder exits and the OS recycles its PID to an
					// unrelated live process) or a just-released-and-recreated lock
					// could be misjudged, letting a second holder in.
					recover =
						!pidIsAlive(currentOwner.pid) && ageMs > LOCK_OWNERLESS_STALE_MS;
				} else {
					// Unreadable owner record (corrupt/partial): only stale by age.
					recover = ageMs > LOCK_OWNERLESS_STALE_MS;
				}
			} catch {
				// The file vanished between EEXIST and stat: a concurrent release.
				// Fall through to backoff and retry the acquire.
				recover = false;
			}
			if (recover) {
				try {
					// Claim the stale lock atomically: rename is atomic, so only one
					// racer wins moving THIS file out of the way. A process can never
					// unlink a lock another has just legitimately re-created, because
					// rename fails (ENOENT) once the file has been moved.
					const dead = `${lock}.dead.${process.pid}.${token()}`;
					renameSync(lock, dead);
					rmSync(dead, { force: true });
					continue;
				} catch {}
			}
			if (Date.now() >= deadline)
				throw new Error("proof-chain store lock timeout");
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
		}
	}

	try {
		recoverTransactionUnlocked(dir);
		return operation(dir);
	} finally {
		// Release must be atomic against a concurrent stale-recovery. A naive
		// "readLockOwner(token-check) then unlink(lock)" has a TOCTOU window: between
		// the check and the unlink another racer could reclaim the lock and re-create
		// it, and our unlink would then delete THAT racer's live lock, admitting a
		// second holder. Instead, verify we still own it, then rename OUR lock file
		// to a unique path in one atomic step: rename fails (ENOENT) if a reclaimer
		// already moved it, so we can never destroy a lock we no longer own. Only
		// then unlink the renamed file.
		const currentOwner = readLockOwner(lock);
		if (currentOwner?.token === owner.token) {
			const released = `${lock}.released.${process.pid}.${token()}`;
			try {
				renameSync(lock, released);
				rmSync(released, { force: true });
			} catch {}
		}
	}
}

const EMPTY_STATE: ChainState = {
	lastSeq: -1,
	lastHash: GENESIS_PREV,
	lastCommitHash: "",
	pendingOps: [],
	commitIntents: [],
	totalCommits: 0,
	totalOps: 0,
	commitments: [],
};

function emptyState(): ChainState {
	return { ...EMPTY_STATE, pendingOps: [], commitIntents: [], commitments: [] };
}

function validToolOp(value: unknown): value is ToolOp {
	if (!isObject(value)) return false;
	return (
		typeof value.tool === "string" &&
		typeof value.inputHash === "string" &&
		typeof value.sessionId === "string" &&
		typeof value.repoCwd === "string" &&
		typeof value.timestamp === "number" &&
		Number.isFinite(value.timestamp) &&
		(value.filePath === undefined || typeof value.filePath === "string") &&
		(value.command === undefined || typeof value.command === "string") &&
		(value.model === undefined || typeof value.model === "string")
	);
}

function validLegacyToolOp(
	value: unknown,
): value is Omit<ToolOp, "sessionId" | "repoCwd"> {
	if (
		!isObject(value) ||
		value.sessionId !== undefined ||
		value.repoCwd !== undefined
	)
		return false;
	return validToolOp({ ...value, sessionId: "legacy", repoCwd: "legacy" });
}

function migrateLegacyToolOp(
	value: Omit<ToolOp, "sessionId" | "repoCwd">,
): ToolOp {
	const migrated: ToolOp = {
		tool: value.tool,
		inputHash: value.inputHash,
		sessionId: "legacy",
		repoCwd: "legacy",
		timestamp: value.timestamp,
	};
	if (value.filePath !== undefined) migrated.filePath = value.filePath;
	if (value.command !== undefined) {
		migrated.command = `sha256:${createHash("sha256").update(value.command).digest("hex")}`;
	}
	if (value.model !== undefined) migrated.model = value.model;
	return migrated;
}

function validCommitIntentBase(
	value: unknown,
): value is Record<string, unknown> {
	if (!isObject(value)) return false;
	return (
		typeof value.sessionId === "string" &&
		typeof value.inputHash === "string" &&
		typeof value.preHead === "string" &&
		typeof value.repoCwd === "string" &&
		typeof value.timestamp === "number" &&
		Number.isFinite(value.timestamp)
	);
}

function validCommitIntent(value: unknown): value is CommitIntent {
	return (
		validCommitIntentBase(value) &&
		typeof value.model === "string" &&
		value.model.trim().length > 0 &&
		(value.provider === undefined || typeof value.provider === "string")
	);
}

// Intents written before model binding was introduced cannot safely mint a
// provenance receipt. Accept and discard them during migration rather than
// treating a valid old state file as corrupt.
function validLegacyCommitIntent(value: unknown): boolean {
	return validCommitIntentBase(value) && value.model === undefined;
}

function parseState(raw: string): { state: ChainState; migrated: boolean } {
	const parsed = JSON.parse(raw);
	if (
		!isObject(parsed) ||
		!Number.isInteger(parsed.lastSeq) ||
		(parsed.lastSeq as number) < -1 ||
		typeof parsed.lastHash !== "string" ||
		typeof parsed.lastCommitHash !== "string" ||
		!Array.isArray(parsed.pendingOps) ||
		!parsed.pendingOps.every(
			(op) => validToolOp(op) || validLegacyToolOp(op),
		) ||
		(parsed.commitIntents !== undefined &&
			(!Array.isArray(parsed.commitIntents) ||
				!parsed.commitIntents.every(
					(intent) =>
						validCommitIntent(intent) || validLegacyCommitIntent(intent),
				))) ||
		!Number.isInteger(parsed.totalCommits) ||
		(parsed.totalCommits as number) < 0 ||
		!Number.isInteger(parsed.totalOps) ||
		(parsed.totalOps as number) < 0
	) {
		throw new Error("proof-chain state schema is invalid");
	}
	const migrated =
		parsed.pendingOps.some(validLegacyToolOp) ||
		parsed.commitIntents === undefined ||
		(Array.isArray(parsed.commitIntents) &&
			parsed.commitIntents.some(validLegacyCommitIntent));
	const state = {
		...parsed,
		pendingOps: parsed.pendingOps.map((op) =>
			validLegacyToolOp(op) ? migrateLegacyToolOp(op) : op,
		),
		commitIntents: (parsed.commitIntents ?? []).filter(validCommitIntent),
		commitments: Array.isArray(parsed.commitments) ? parsed.commitments : [],
	} as unknown as ChainState;
	return { state, migrated };
}

function readStateUnlocked(dir: string): ChainState {
	const path = statePath(dir);
	try {
		const raw = readRegularFile(path);
		if (raw === undefined) return emptyState();
		const parsed = parseState(raw);
		if (parsed.migrated)
			writeAtomic(path, JSON.stringify(parsed.state, null, 2) + "\n");
		return parsed.state;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`proof-chain state is corrupt: ${message}`);
	}
}

function writeStateUnlocked(state: ChainState, dir: string): void {
	parseState(JSON.stringify(state));
	writeAtomic(statePath(dir), JSON.stringify(state, null, 2) + "\n");
}

function parseChain(raw: string): CommitReceipt[] {
	const lines = raw.split("\n");
	if (lines.at(-1) === "") lines.pop();
	if (lines.length === 0) throw new Error("proof-chain receipt chain is empty");
	const receipts = lines.map((line, index) => {
		try {
			return JSON.parse(line) as CommitReceipt;
		} catch {
			throw new Error(
				`proof-chain receipt chain is corrupt: invalid JSONL at line ${index + 1}`,
			);
		}
	});
	const verification = verifyChain(receipts, { requireSignedV2: true });
	if (!verification.valid) {
		throw new Error(
			`proof-chain receipt chain is corrupt: verification failed at index ${verification.brokenIndex} (${verification.reason})`,
		);
	}
	return receipts;
}

function readChainUnlocked(dir: string): CommitReceipt[] {
	const raw = readRegularFile(chainPath(dir));
	return raw === undefined ? [] : parseChain(raw);
}

function reconcileUnlocked(dir: string, state: ChainState): CommitReceipt[] {
	const chain = readChainUnlocked(dir);
	if (state.lastSeq === -1) {
		if (
			chain.length !== 0 ||
			state.totalCommits !== 0 ||
			state.lastHash !== GENESIS_PREV ||
			state.lastCommitHash !== ""
		) {
			throw new Error(
				"proof-chain state/chain mismatch: uncommitted state has receipt history",
			);
		}
		return chain;
	}
	if (chain.length === 0)
		throw new Error(
			"proof-chain state/chain mismatch: receipt chain is missing",
		);
	const last = chain.at(-1)!;
	if (
		last.seq !== state.lastSeq ||
		last.hash !== state.lastHash ||
		last.commitHash !== state.lastCommitHash ||
		chain.length !== state.totalCommits
	) {
		throw new Error("proof-chain state/chain head mismatch");
	}
	return chain;
}

function pruneCommitIntents(state: ChainState, now = Date.now()): boolean {
	const live = state.commitIntents.filter(
		(intent) => now - intent.timestamp <= COMMIT_INTENT_TTL_MS,
	);
	if (live.length === state.commitIntents.length) return false;
	state.commitIntents = live;
	return true;
}

export function readState(settings?: ProofChainSettings): ChainState {
	return withStoreLock(settings, (dir) => {
		const state = readStateUnlocked(dir);
		reconcileUnlocked(dir, state);
		if (pruneCommitIntents(state)) writeStateUnlocked(state, dir);
		return state;
	});
}

export function writeState(
	state: ChainState,
	settings?: ProofChainSettings,
): void {
	withStoreLock(settings, (dir) => writeStateUnlocked(state, dir));
}

export function readChain(settings?: ProofChainSettings): CommitReceipt[] {
	return withStoreLock(settings, (dir) => {
		const state = readStateUnlocked(dir);
		return reconcileUnlocked(dir, state);
	});
}

export function appendReceipt(
	_receipt: CommitReceipt,
	_settings?: ProofChainSettings,
): never {
	throw new Error("direct proof receipt append is unsafe; use commitOps");
}

export function pushOp(op: ToolOp, settings?: ProofChainSettings): void {
	withStoreLock(settings, (dir) => {
		const state = readStateUnlocked(dir);
		reconcileUnlocked(dir, state);
		state.pendingOps.push(op);
		state.totalOps++;
		writeStateUnlocked(state, dir);
	});
}

export function recordCommitIntent(
	intent: CommitIntent,
	settings?: ProofChainSettings,
): void {
	withStoreLock(settings, (dir) => {
		const state = readStateUnlocked(dir);
		reconcileUnlocked(dir, state);
		pruneCommitIntents(state);
		state.commitIntents = state.commitIntents.filter(
			(item) =>
				item.sessionId !== intent.sessionId ||
				item.inputHash !== intent.inputHash ||
				item.repoCwd !== intent.repoCwd,
		);
		state.commitIntents.push(intent);
		writeStateUnlocked(state, dir);
	});
}
export function takeCommitIntent(
	sessionId: string,
	inputHash: string,
	repoCwd: string,
	settings?: ProofChainSettings,
): CommitIntent | undefined {
	return withStoreLock(settings, (dir) => {
		const state = readStateUnlocked(dir);
		reconcileUnlocked(dir, state);
		const pruned = pruneCommitIntents(state);
		const matches = (item: CommitIntent) =>
			item.sessionId === sessionId &&
			item.inputHash === inputHash &&
			item.repoCwd === repoCwd;
		const intent = state.commitIntents.find(matches);
		const remaining = state.commitIntents.filter((item) => !matches(item));
		if (pruned || remaining.length !== state.commitIntents.length) {
			state.commitIntents = remaining;
			writeStateUnlocked(state, dir);
		}
		return intent;
	});
}

export function commitOps(
	params: {
		commitHash: string;
		prevCommitHash: string;
		diff: string | Uint8Array;
		sessionId: string;
		repoCwd: string;
		model: string;
		provider?: string;
		userPrompt: string;
		seed?: number;
		includeSessionCommitments?: boolean;
		commitOp?: ToolOp;
	},
	settings?: ProofChainSettings,
): CommitReceipt | null {
	return withStoreLock(settings, (dir) => {
		const state = readStateUnlocked(dir);
		const currentChain = reconcileUnlocked(dir, state);
		for (const target of [statePath(dir), chainPath(dir), walPath(dir)]) {
			regularStat(`${target}.tmp`);
		}
		const matchesCommit = (op: ToolOp) =>
			op.sessionId === params.sessionId && op.repoCwd === params.repoCwd;
		const matchedOps = state.pendingOps.filter(matchesCommit);
		const ops = params.commitOp ? [...matchedOps, params.commitOp] : matchedOps;
		const remainingOps = state.pendingOps.filter((op) => !matchesCommit(op));
		const identity = loadOrCreateProofIdentity(dir);
		const previousSigner = currentChain.at(-1)?.signerKeyId;
		if (previousSigner !== undefined && previousSigner !== identity.keyId) {
			throw new Error(
				"proof-chain signing key does not match the receipt chain",
			);
		}
		const sessionCommitments = params.includeSessionCommitments
			? state.commitments
					.filter((item) => item.sessionId === params.sessionId)
					.map((item) => item.hash)
			: undefined;
		const receipts: CommitReceipt[] = [];
		let nextSeq = state.lastSeq;
		let nextHash = state.lastHash;
		let nextTotalCommits = state.totalCommits;

		if (nextSeq === -1) {
			const genesis = signReceipt(
				createGenesis(params.sessionId, params.model, params.provider),
				identity,
			);
			receipts.push(genesis);
			nextSeq = 0;
			nextHash = genesis.hash;
			nextTotalCommits = 1;
		}

		const receipt = signReceipt(
			createCommitReceipt({
				seq: nextSeq + 1,
				commitHash: params.commitHash,
				prevCommitHash: params.prevCommitHash,
				prevProofHash: nextHash,
				diff: params.diff,
				ops,
				sessionId: params.sessionId,
				model: params.model,
				provider: params.provider,
				userPrompt: params.userPrompt,
				seed: params.seed,
				commitments: sessionCommitments,
			}),
			identity,
		);
		receipts.push(receipt);

		const nextState: ChainState = {
			...state,
			lastSeq: receipt.seq,
			lastHash: receipt.hash,
			lastCommitHash: receipt.commitHash,
			pendingOps: remainingOps,
			commitments: params.includeSessionCommitments
				? state.commitments.filter(
						(item) => item.sessionId !== params.sessionId,
					)
				: state.commitments,
			totalCommits: nextTotalCommits + 1,
			totalOps: state.totalOps + (params.commitOp ? 1 : 0),
		};
		const nextChain = [...currentChain, ...receipts];
		const wal: TransactionWal = {
			version: 1,
			originalState: snapshotFile(statePath(dir)),
			originalChain: snapshotFile(chainPath(dir)),
		};
		const walRaw = JSON.stringify(wal) + "\n";

		writeAtomic(walPath(dir), walRaw);
		try {
			writeAtomic(
				chainPath(dir),
				nextChain.map((item) => JSON.stringify(item)).join("\n") + "\n",
			);
			if (settings?._testCrashAfterChain) process.kill(process.pid, "SIGKILL");
			writeStateUnlocked(nextState, dir);
			unlinkSync(walPath(dir));
			syncDirectory(dir);
		} catch (error) {
			try {
				rollbackWalUnlocked(dir, wal);
				removeRegularFile(walPath(dir));
				syncDirectory(dir);
			} catch (rollbackError) {
				throw new AggregateError(
					[error, rollbackError],
					"proof-chain transaction and rollback failed",
				);
			}
			throw error;
		}

		return receipt;
	});
}
/** Active (uncommitted) commitments for a session, e.g. to pass into commitOps. */
export function takeSessionCommitments(
	sessionId: string,
	settings?: ProofChainSettings,
): string[] {
	return withStoreLock(settings, (dir) => {
		const state = readStateUnlocked(dir);
		reconcileUnlocked(dir, state);
		const hashes = state.commitments
			.filter((c) => c.sessionId === sessionId)
			.map((c) => c.hash);
		state.commitments = state.commitments.filter(
			(c) => c.sessionId !== sessionId,
		);
		writeStateUnlocked(state, dir);
		return hashes;
	});
}

export function resetChain(settings?: ProofChainSettings): void {
	withStoreLock(settings, (dir) => {
		const paths = [chainPath(dir), statePath(dir), walPath(dir)];
		for (const path of paths) regularStat(path);
		for (const path of paths) removeRegularFile(path);
		syncDirectory(dir);
	});
}
