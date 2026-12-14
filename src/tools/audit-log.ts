// Svelka audit trail — append-only log of every tool call, with secrets redacted.
//
// Every tool invocation passes through makeExecuteTool (tools/registry.ts). When
// the entrypoint wires an AuditLog into ToolContext, each call is recorded here
// as a JSONL line: timestamp, tool name, redacted input, redacted result, and
// whether it errored. The "why" (intent) is the model's own tool-call reasoning,
// which the engine already persists in the transcript; this log is the compact,
// machine-readable "what happened" trail.
//
// Secrets are redacted with redactSecrets() before anything touches disk, so a
// hostile tool call that echoes an API key never lands in the audit file.

import { mkdirSync, appendFileSync, existsSync, lstatSync, openSync, fstatSync, readSync, closeSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { resolveNakataStateDir } from "../utils/nakata-state-dir.ts";


export interface AuditEntry {
	/** ISO timestamp of the call. */
	ts: string;
	/** Tool name (canonical, as registered). */
	tool: string;
	/** Redacted tool input (JSON). */
	input: string;
	/** Redacted result content. */
	result: string;
	/** True when the call returned isError or threw. */
	error: boolean;
	/** Elapsed wall-clock ms for the call. */
	ms: number;
	/** Canonical hash-payload format. Absent on legacy v1 signed entries. */
	chainVersion?: 2;
	/** Hash of the previous entry in this file (tamper-evidence chain).
	 *  Absent on legacy lines written before the chain existed. */
	prevHash?: string;
	/** sha256(canonical chain payload). Tampering with any field breaks the
	 *  chain at this line, detectable via verifyAuditLog(). */
	hash?: string;
}

type AuditRecordInput = Omit<AuditEntry, "ts" | "chainVersion" | "prevHash" | "hash">;

/** Chain seed for the first audited call in a file. */
export const AUDIT_GENESIS_HASH = "0".repeat(64);
const SAFE_AUDIT_SESSION_ID = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,180}$/;
const AUDIT_TAIL_CHUNK = 8 * 1024;
const AUDIT_VERIFY_CHUNK = 64 * 1024;
const MAX_AUDIT_READ_LIMIT = 10_000;

interface AuditPaths { svelkaDir: string; dir: string; path: string }

function auditPaths(cwd: string, sessionId: string): AuditPaths {
	const svelkaDir = resolveNakataStateDir(cwd);
	const dir = join(svelkaDir, "audit");
	const file = SAFE_AUDIT_SESSION_ID.test(sessionId)
		? `${sessionId}.jsonl`
		: `session-${createHash("sha256").update(sessionId).digest("hex")}.jsonl`;
	return { svelkaDir, dir, path: join(dir, file) };
}

function assertAuditPathSafe(paths: AuditPaths): void {
	for (const path of [paths.svelkaDir, paths.dir, paths.path]) {
		try {
			if (lstatSync(path).isSymbolicLink()) {
				throw new Error(`audit log refuses symlink: ${path}`);
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
}

/** Legacy payload retained strictly for verification of already-written v1 links. */
function auditChainPayloadV1(prev: string, e: AuditEntry): string {
	return [prev, e.ts, e.tool, e.input, e.result, String(e.error), String(e.ms)].join("|");
}

/** v2 preserves field boundaries so delimiter characters cannot be redistributed. */
function auditChainPayloadV2(prev: string, e: AuditEntry): string {
	return JSON.stringify([2, prev, e.ts, e.tool, e.input, e.result, e.error, e.ms]);
}

function auditChainPayload(prev: string, e: AuditEntry): string {
	return e.chainVersion === 2 ? auditChainPayloadV2(prev, e) : auditChainPayloadV1(prev, e);
}

/**
 * Iterate complete JSONL lines newest first without loading the entire file.
 * Split on ASCII LF at the byte level, then decode complete lines so a UTF-8
 * code point crossing a chunk boundary is never damaged.
 */
function* reverseAuditLines(path: string): Generator<string> {
	const fd = openSync(path, "r");
	try {
		let position = fstatSync(fd).size;
		const buffer = Buffer.allocUnsafe(AUDIT_TAIL_CHUNK);
		let parts: Buffer[] = [];
		while (position > 0) {
			const length = Math.min(buffer.length, position);
			position -= length;
			const count = readSync(fd, buffer, 0, length, position);
			if (count !== length) throw new Error("audit log short read");
			let end = count;
			for (let i = count - 1; i >= 0; i--) {
				if (buffer[i] !== 10) continue;
				if (end > i + 1) parts.push(Buffer.from(buffer.subarray(i + 1, end)));
				const raw = Buffer.concat(parts.reverse()).toString("utf8");
				parts = [];
				end = i;
				if (raw.trim() !== "") yield raw;
			}
			if (end > 0) parts.push(Buffer.from(buffer.subarray(0, end)));
		}
		if (parts.length > 0) {
			const raw = Buffer.concat(parts.reverse()).toString("utf8");
			if (raw.trim() !== "") yield raw;
		}
	} finally {
		closeSync(fd);
	}
}

export interface AuditLog {
	/** Append one entry. Never throws on disk failure (audit must not break the run). */
	record(entry: AuditRecordInput): void;
	/** Absolute path of the audit file for this session. */
	path: string;
}

/** Build an append-only audit log under <cwd>/.svelka/audit/<sessionId>.jsonl.
 *  Each line carries a sha256 hash chain (prevHash/hash) so silent edits to
 *  the trail are detectable afterwards via verifyAuditLog(). */
export function createAuditLog(cwd: string, sessionId: string): AuditLog {
	const paths = auditPaths(cwd, sessionId);
	assertAuditPathSafe(paths);
	mkdirSync(paths.dir, { recursive: true });
	assertAuditPathSafe(paths);
	const path = paths.path;
	// Resume an existing file's chain from its last signed line so appended
	// calls (session continuation) stay linked instead of starting over.
	let lastHash = AUDIT_GENESIS_HASH;
	try {
		if (existsSync(path)) {
			for (const tail of reverseAuditLines(path)) {
				const parsed = JSON.parse(tail) as AuditEntry;
				if (parsed && typeof parsed.hash === "string") lastHash = parsed.hash;
				break;
			}
		}
	} catch {
		// Unreadable/corrupt tail falls back to genesis; verification will flag it.
	}
	return {
		path,
		record(entry) {
			try {
				assertAuditPathSafe(paths);
				const line: AuditEntry = {
					ts: new Date().toISOString(),
					...entry,
					chainVersion: 2,
				};
				line.prevHash = lastHash;
				line.hash = createHash("sha256")
					.update(auditChainPayload(lastHash, line))
					.digest("hex");
				appendFileSync(path, `${JSON.stringify(line)}\n`, "utf8");
				// Advance only after the append succeeds: pointing the next entry at a
				// hash that never reached disk makes verification report tampering.
				lastHash = line.hash;
			} catch {
				// Audit is best-effort; a full disk or unsafe path must not kill the agent run.
			}
		},
	};
}

/** Read back the audit entries for a session. Empty array when none / not found. */
export function readAuditLog(
	cwd: string,
	sessionId: string,
	limit = 200,
): AuditEntry[] {
	// Reject non-finite limits and clamp oversized requests to bound memory.
	if (!Number.isFinite(limit) || limit <= 0) return [];
	const count = Math.min(Math.floor(limit), MAX_AUDIT_READ_LIMIT);
	if (count === 0) return [];
	try {
		const paths = auditPaths(cwd, sessionId);
		assertAuditPathSafe(paths);
		if (!existsSync(paths.path)) return [];
		const out: AuditEntry[] = [];
		for (const raw of reverseAuditLines(paths.path)) {
			try {
				const parsed: unknown = JSON.parse(raw);
				if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
				out.push(parsed as AuditEntry);
				if (out.length === count) break;
			} catch {
				// Skip invalid JSON; continue until enough valid records are found.
			}
		}
		return out.reverse();
	} catch {
		return [];
	}
}

export interface AuditVerifyResult {
	/** Total non-empty JSONL lines in the file. */
	total: number;
	/** Lines that carry chain fields (legacy pre-chain lines are excluded). */
	chained: number;
	/** True when every chained entry links back correctly and re-hashes to
	 *  its stored value. Legacy-only files report ok=true with chained=0. */
	ok: boolean;
	/** 1-based file line of the first broken link when !ok. */
	brokenAt?: number;
}

/** Re-hash every chained entry and check each link against its predecessor.
 *  Legacy unsigned records are accepted only as a prefix before the signed
 *  chain starts; once signed history exists, dropping chain fields is tampering.
 *  Decode forward in chunks while retaining only the current logical line. */
export function verifyAuditLog(cwd: string, sessionId: string): AuditVerifyResult {
	let total = 0;
	let chained = 0;
	const fail = (lineNo: number): AuditVerifyResult => ({ total, chained, ok: false, brokenAt: lineNo });
	try {
		const paths = auditPaths(cwd, sessionId);
		assertAuditPathSafe(paths);
		if (!existsSync(paths.path)) return { total: 0, chained: 0, ok: true };

		const fd = openSync(paths.path, "r");
		try {
			const buffer = Buffer.allocUnsafe(AUDIT_VERIFY_CHUNK);
			const decoder = new StringDecoder("utf8");
			let fragments: string[] = [];
			let lineNo = 0;
			let expectedPrev = AUDIT_GENESIS_HASH;
			let signedStarted = false;

			const verifyLine = (raw: string): AuditVerifyResult | undefined => {
				lineNo++;
				if (raw.trim() === "") return;
				total++;
				let parsed: AuditEntry;
				try {
					parsed = JSON.parse(raw) as AuditEntry;
				} catch {
					return fail(lineNo);
				}
				if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return fail(lineNo);
				const chainVersion = (parsed as AuditEntry & { chainVersion?: unknown }).chainVersion;
				if (chainVersion !== undefined && chainVersion !== 2) return fail(lineNo);
				const hasHash = typeof parsed.hash === "string";
				const hasPrevHash = typeof parsed.prevHash === "string";
				if (!hasHash && !hasPrevHash) {
					if (chainVersion !== undefined || signedStarted) return fail(lineNo);
					return;
				}
				if (!hasHash || !hasPrevHash) return fail(lineNo);
				signedStarted = true;
				chained++;
				if (parsed.prevHash !== expectedPrev) return fail(lineNo);
				const recomputed = createHash("sha256")
					.update(auditChainPayload(parsed.prevHash, parsed))
					.digest("hex");
				if (recomputed !== parsed.hash) return fail(lineNo);
				expectedPrev = parsed.hash;
			};

			for (;;) {
				const count = readSync(fd, buffer, 0, buffer.length, null);
				const segment = count ? decoder.write(buffer.subarray(0, count)) : decoder.end();
				let start = 0;
				for (let newline = segment.indexOf("\n", start); newline !== -1; newline = segment.indexOf("\n", start)) {
					const raw = fragments.length
						? fragments.join("") + segment.slice(start, newline)
						: segment.slice(start, newline);
					fragments = [];
					const failure = verifyLine(raw);
					if (failure) return failure;
					start = newline + 1;
				}
				if (start < segment.length) fragments.push(segment.slice(start));
				if (count === 0) {
					if (fragments.length > 0) {
						const failure = verifyLine(fragments.join(""));
						if (failure) return failure;
					}
					break;
				}
			}
			return { total, chained, ok: true };
		} finally {
			closeSync(fd);
		}
	} catch {
		return fail(total + 1);
	}
}
