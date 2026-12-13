/**
 * Local daily quota for free image generation (Flux HF / Pollinations).
 * Not a server wallet: best-effort counter under ~/.svelka so abuse on one
 * machine is capped. Default 25/day (pin 2026-07-24, lowered from 100:
 * free must not look more generous than Pro's 50 paid images/month).
 *
 * Override: SVELKA_FREE_IMAGE_DAILY_LIMIT=25|50|…
 */

import { mkdirSync, readFileSync, writeFileSync, existsSync, openSync, closeSync, unlinkSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

// Cross-process lock for the quota read-modify-write. The quota is shared by
// multiple svelka instances (CLI + WhatsApp bot), so an in-process guard is
// useless: two processes could both read count=99, both pass the limit check,
// and both consume a free (paid-upstream) image. An O_EXCL lockfile serialises
// them; a crashed holder is recovered via a stale timeout so it can't deadlock.
function quotaSleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function withQuotaLock<T>(path: string, fn: () => T): T {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const lp = `${path}.lock`;
	const STALE_MS = 5000;
	const MAX_TRIES = 100; // ~0.5s
	let fd: number | undefined;
	for (let i = 0; i < MAX_TRIES && fd === undefined; i++) {
		try {
			fd = openSync(lp, "wx");
		} catch (e) {
			if ((e as { code?: string }).code !== "EEXIST") throw e;
			try {
				if (Date.now() - statSync(lp).mtimeMs > STALE_MS) unlinkSync(lp);
			} catch { /* lock vanished; retry */ }
			quotaSleepSync(5);
		}
	}
	// Couldn't acquire: proceed rather than block the user (best-effort).
	if (fd === undefined) return fn();
	try {
		return fn();
	} finally {
		try { closeSync(fd); } catch { /* already closed */ }
		try { unlinkSync(lp); } catch { /* already removed */ }
	}
}

export const DEFAULT_DAILY_FREE_IMAGE_LIMIT = 25;

interface QuotaFile {
	/** Local calendar day YYYY-MM-DD */
	day: string;
	count: number;
}

function quotaPath(env: NodeJS.ProcessEnv = process.env): string {
	const home = env.HOME || env.USERPROFILE || homedir();
	return join(home, ".svelka", "free-image-quota.json");
}

export function todayKey(d = new Date()): string {
	const y = d.getFullYear();
	const m = String(d.getMonth() + 1).padStart(2, "0");
	const day = String(d.getDate()).padStart(2, "0");
	return `${y}-${m}-${day}`;
}

export function dailyFreeImageLimit(env: NodeJS.ProcessEnv = process.env): number {
	const raw = env.SVELKA_FREE_IMAGE_DAILY_LIMIT?.trim();
	if (raw && Number.isFinite(Number(raw)) && Number(raw) >= 0) {
		return Math.floor(Number(raw));
	}
	return DEFAULT_DAILY_FREE_IMAGE_LIMIT;
}

function load(path: string): QuotaFile {
	try {
		const j = JSON.parse(readFileSync(path, "utf8")) as QuotaFile;
		if (typeof j.day === "string" && typeof j.count === "number") {
			return { day: j.day, count: Math.max(0, Math.floor(j.count)) };
		}
	} catch {
		/* missing/corrupt → fresh */
	}
	return { day: todayKey(), count: 0 };
}

function save(path: string, data: QuotaFile): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	writeFileSync(path, JSON.stringify(data), { mode: 0o600 });
}

export interface FreeQuotaStatus {
	day: string;
	used: number;
	limit: number;
	remaining: number;
	ok: boolean;
}

/** Read-only snapshot for today (resets count if day rolled). */
export function freeImageQuotaStatus(
	env: NodeJS.ProcessEnv = process.env,
	now = new Date(),
): FreeQuotaStatus {
	const path = quotaPath(env);
	const limit = dailyFreeImageLimit(env);
	const day = todayKey(now);
	let data = load(path);
	if (data.day !== day) data = { day, count: 0 };
	const remaining = Math.max(0, limit - data.count);
	return {
		day,
		used: data.count,
		limit,
		remaining,
		ok: data.count < limit,
	};
}

/**
 * Reserve one free generation if under limit.
 * Returns status after reserve, or error message if blocked.
 */
export function tryConsumeFreeImageSlot(
	env: NodeJS.ProcessEnv = process.env,
	now = new Date(),
): { ok: true; status: FreeQuotaStatus } | { ok: false; message: string; status: FreeQuotaStatus } {
	const path = quotaPath(env);
	const limit = dailyFreeImageLimit(env);
	const day = todayKey(now);
	return withQuotaLock(path, () => {
	let data = load(path);
	if (data.day !== day) data = { day, count: 0 };

	if (data.count >= limit) {
		const status: FreeQuotaStatus = {
			day,
			used: data.count,
			limit,
			remaining: 0,
			ok: false,
		};
		return {
			ok: false,
			status,
			message:
				`Free image daily limit reached (${data.count}/${limit} on ${day}). ` +
				`Resets tomorrow. Paid: /image --model nakata-pro (Coding plan + image pack). ` +
				`Override limit: SVELKA_FREE_IMAGE_DAILY_LIMIT.`,
		};
	}

	data.count += 1;
	save(path, data);
	const status: FreeQuotaStatus = {
		day,
		used: data.count,
		limit,
		remaining: Math.max(0, limit - data.count),
		ok: true,
	};
	return { ok: true, status };
	});
}

/**
 * Refund one slot after a failed generation (best-effort).
 * Never goes below 0; only refunds same calendar day.
 */
export function refundFreeImageSlot(
	env: NodeJS.ProcessEnv = process.env,
	now = new Date(),
): void {
	const path = quotaPath(env);
	if (!existsSync(path)) return;
	const day = todayKey(now);
	const data = load(path);
	if (data.day !== day || data.count <= 0) return;
	data.count -= 1;
	save(path, data);
}
