// Taint Firewall: private, append-only JSONL ledger + atomic sequence state.
// All paths are guarded; invalid links and non-regular files fail closed.

import { constants, chmodSync, closeSync, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runtimeHome } from "../profile/runtime.ts";
import { redactSecrets } from "../agent/secret-guard.ts";
import { atomicWriteFile } from "../utils/atomic-write.ts";
import { withDirLock } from "../utils/dir-lock.ts";
import { resolveNakataStateDir } from "../utils/nakata-state-dir.ts";
import { assertNoSymlinkAncestors } from "../utils/private-path.ts";
import type { RiskBand, TaintLedgerState, TaintRecord, TaintVerdict, TrustLevel } from "./types.ts";

const MAX_STATE_BYTES = 64 * 1024;
const MAX_LEDGER_BYTES = 8 * 1024 * 1024;
const RISK_BANDS: RiskBand[] = ["none", "low", "medium", "high"];

function baseDir(): string {
	return process.env.SVELKA_HOME ?? runtimeHome();
}
function checked(path: string): string {
	assertNoSymlinkAncestors(path, "taint ledger");
	if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
		throw new Error("taint ledger refuses symlink");
	}
	return path;
}
function ledgerDir(): string {
	const root = checked(resolveNakataStateDir(baseDir()));
	const dir = checked(join(root, "taint-ledger"));
	const stat = lstatSync(dir, { throwIfNoEntry: false });
	if (stat && !stat.isDirectory()) throw new Error("taint ledger directory is invalid");
	return dir;
}
function ledgerPath(): string { return checked(join(ledgerDir(), "ledger.jsonl")); }
function statePath(): string { return checked(join(ledgerDir(), "state.json")); }
function lockPath(): string { return checked(join(ledgerDir(), ".state.lock")); }

function ensureLedgerDir(): void {
	const dir = ledgerDir();
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	checked(dir);
	if (!lstatSync(dir).isDirectory()) throw new Error("taint ledger directory is invalid");
	chmodSync(dir, 0o700);
}
function checkedFile(path: string): string {
	checked(path);
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (stat && !stat.isFile()) throw new Error("taint ledger file is not regular");
	return path;
}
function readBounded(path: string, max: number): string | null {
	let fd: number | undefined;
	try {
		checkedFile(path);
		fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const before = fstatSync(fd);
		if (!before.isFile() || before.size > max) return null;
		const chunks: Buffer[] = [];
		const buffer = Buffer.alloc(64 * 1024);
		let total = 0;
		while (total <= max) {
			const count = readSync(fd, buffer, 0, Math.min(buffer.length, max + 1 - total), null);
			if (count === 0) break;
			total += count;
			if (total > max) return null;
			chunks.push(Buffer.from(buffer.subarray(0, count)));
		}
		const after = fstatSync(fd);
		if (after.size !== total || after.dev !== before.dev || after.ino !== before.ino) return null;
		return Buffer.concat(chunks).toString("utf8");
	} catch { return null; }
	finally { if (fd !== undefined) closeSync(fd); }
}

const EMPTY_STATE: TaintLedgerState = {
	lastSeq: 0, total: 0, byRisk: { none: 0, low: 0, medium: 0, high: 0 },
};
function emptyState(): TaintLedgerState {
	return { ...EMPTY_STATE, byRisk: { ...EMPTY_STATE.byRisk } };
}
function isObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
function nonnegativeCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
export function readState(): TaintLedgerState {
	try {
		const text = readBounded(statePath(), MAX_STATE_BYTES);
		if (text === null) return emptyState();
		const parsed: unknown = JSON.parse(text);
		if (!isObject(parsed) || !isObject(parsed.byRisk) ||
			!nonnegativeCount(parsed.lastSeq) || !nonnegativeCount(parsed.total) ||
			!RISK_BANDS.every((band) => nonnegativeCount((parsed.byRisk as Record<string, unknown>)[band]))) return emptyState();
		const risk = parsed.byRisk as Record<RiskBand, number>;
		return {
			lastSeq: parsed.lastSeq as number, total: parsed.total as number,
			byRisk: { none: risk.none, low: risk.low, medium: risk.medium, high: risk.high },
		};
	} catch { return emptyState(); }
}
function writeState(state: TaintLedgerState): void {
	const p = checkedFile(statePath());
	atomicWriteFile(p, JSON.stringify(state, null, 2) + "\n");
}
function withStateLock<T>(fn: () => T): T {
	ensureLedgerDir();
	const lock = lockPath();
	return withDirLock(lock, () => {
		checkedFile(ledgerPath());
		checkedFile(statePath());
		return fn();
	});
}

export function readLedger(limit?: number): TaintRecord[] {
	if (limit !== undefined && (!Number.isFinite(limit) || limit <= 0)) return [];
	const boundedLimit = limit === undefined ? undefined : Math.floor(limit);
	if (boundedLimit === 0) return [];
	try {
		const text = readBounded(ledgerPath(), MAX_LEDGER_BYTES);
		if (text === null) return [];
		const rows: TaintRecord[] = [];
		for (const line of text.split("\n")) {
			if (!line.trim()) continue;
			try {
				const parsed: unknown = JSON.parse(line);
				if (isObject(parsed)) rows.push(parsed as unknown as TaintRecord);
			} catch {
				// A corrupt or partial JSONL frame must not hide earlier audit records.
			}
		}
		return boundedLimit === undefined ? rows : rows.slice(-boundedLimit);
	} catch { return []; }
}
function redact(sample: string, max = 160): string {
	const clean = redactSecrets(sample).text.replace(/\s+/g, " ").trim();
	return clean.length > max ? clean.slice(0, max - 1) + "…" : clean;
}

/** Append a flagged detection under an OS-process-exclusive directory lock. */
export function appendTaint(params: {
	sessionId: string;
	toolName: string;
	source: TrustLevel;
	verdict: TaintVerdict;
	sample: string;
}): TaintRecord {
	return withStateLock(() => {
		const state = readState();
		const risk: RiskBand = params.verdict.risk;
		const record: TaintRecord = {
			seq: state.lastSeq + 1,
			timestamp: Date.now(),
			sessionId: redactSecrets(params.sessionId).text,
			toolName: redactSecrets(params.toolName).text,
			source: params.source,
			risk,
			score: params.verdict.score,
			signalIds: params.verdict.signals.map((signal) => signal.id),
			sample: redact(params.sample),
		};
		const p = checkedFile(ledgerPath());
		let fd: number | undefined;
		try {
			fd = openSync(p, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
			if (!fstatSync(fd).isFile()) throw new Error("taint ledger output is not a file");
			fchmodSync(fd, 0o600);
			writeFileSync(fd, JSON.stringify(record) + "\n");
			fsyncSync(fd);
		} finally {
			if (fd !== undefined) closeSync(fd);
		}
		writeState({
			lastSeq: record.seq,
			total: state.total + 1,
			byRisk: { ...state.byRisk, [risk]: state.byRisk[risk] + 1 },
		});
		return record;
	});
}
