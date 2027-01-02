import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { CACHE_BREAK_LEDGER } from "../../provider/cache-guard.ts";

const CHUNK_SIZE = 64 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_SKEW_ALLOWANCE_MS = 5 * 60 * 1000;

export interface CacheBreakStats {
	count: number;
	lost: number;
	lastReason: string;
}

/**
 * Scan trailing 64 KB chunks backward from EOF to summarize cache breaks in the
 * last 24h without reading or parsing the entire append-only ledger.
 * Splits raw Buffers on 0x0a before UTF-8 decoding so multi-byte sequences
 * spanning chunk boundaries are never corrupted.
 */
export function summarizeCacheBreaks(
	now = Date.now(),
	ledgerPath = CACHE_BREAK_LEDGER,
	skewAllowanceMs = DEFAULT_SKEW_ALLOWANCE_MS,
): CacheBreakStats {
	let fd: number;
	let fileSize: number;
	try {
		fd = openSync(ledgerPath, "r");
		fileSize = fstatSync(fd).size;
	} catch {
		return { count: 0, lost: 0, lastReason: "" };
	}

	if (fileSize <= 0) {
		try {
			closeSync(fd);
		} catch {
			// ignore close error
		}
		return { count: 0, lost: 0, lastReason: "" };
	}

	const dayAgo = now - DAY_MS;
	const stopBefore = dayAgo - Math.max(0, skewAllowanceMs);
	let count = 0;
	let lost = 0;
	let lastReason = "";

	const processLine = (lineBuf: Buffer): boolean => {
		const line = lineBuf.toString("utf8").trim();
		if (!line) return false;
		try {
			const e = JSON.parse(line) as {
				ts?: string;
				droppedTokens?: number;
				reason?: string;
			};
			const t = e.ts ? Date.parse(e.ts) : Number.NaN;
			if (!Number.isFinite(t)) return false;
			if (t < dayAgo) {
				return t < stopBefore;
			}
			count++;
			lost += e.droppedTokens ?? 0;
			if (!lastReason && e.reason) lastReason = e.reason;
		} catch {
			// skip a corrupt line; the ledger is append-only best-effort
		}
		return false;
	};

	try {
		let pos = fileSize;
		let carry: Buffer<ArrayBufferLike> = Buffer.alloc(0);
		let stopped = false;

		while (pos > 0 && !stopped) {
			const readLen = Math.min(CHUNK_SIZE, pos);
			const readStart = pos - readLen;
			const buf = Buffer.allocUnsafe(readLen);
			let totalRead = 0;
			while (totalRead < readLen) {
				const n = readSync(fd, buf, totalRead, readLen - totalRead, readStart + totalRead);
				if (n <= 0) break;
				totalRead += n;
			}
			if (totalRead === 0) break;

			const slice = totalRead === readLen ? buf : buf.subarray(0, totalRead);
			const chunk = carry.length > 0 ? Buffer.concat([slice, carry]) : slice;

			let lineEnd = chunk.length;
			while (lineEnd > 0) {
				const nl = chunk.lastIndexOf(0x0a, lineEnd - 1);
				if (nl === -1) break;
				if (processLine(chunk.subarray(nl + 1, lineEnd))) {
					stopped = true;
					break;
				}
				lineEnd = nl;
			}

			carry = !stopped && lineEnd > 0 ? Buffer.from(chunk.subarray(0, lineEnd)) : Buffer.alloc(0);
			pos = readStart;
		}

		if (!stopped && carry.length > 0) {
			processLine(carry);
		}
	} catch {
		return { count: 0, lost: 0, lastReason: "" };
	} finally {
		try {
			closeSync(fd);
		} catch {
			// ignore close error
		}
	}

	return { count, lost, lastReason };
}
