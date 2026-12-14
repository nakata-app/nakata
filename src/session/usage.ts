// Per-session token usage, stored alongside the transcript as <id>.usage.json.
// Kept OUT of the JSONL so it never pollutes the conversation replay. Accumulated
// by the query orchestrator on each 'done' event and read by /cost.

import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { runtimeHome } from "../profile/runtime.ts";
import { withDirLock } from "../utils/dir-lock.ts";
import { isValidSessionId, resolveSessionPath } from "./store.ts";
import { estimateModelCost, } from "../cost-router/pricing.ts";

export interface SessionUsage {
	input: number;
	output: number;
	cacheHit: number;
	cacheMiss: number;
	/** Number of runQuery invocations (user turns), NOT individual provider API
	 *  calls (one runQuery may make several within its tool-calling loop). */
	turns: number;
	/** Real current context size: input tokens of the latest turn's last provider
	 *  call. OVERWRITTEN each turn (not summed), so it tracks how full the context
	 *  is right now, vs `input` which is the cumulative billing total. */
	context: number;
	/** Per-local-calendar-day totals. Added in 0.1.1; legacy files omit it. */
	daily?: Record<string, number>;
	/** Per-local-calendar-day cost in USD. Legacy files omit it (forward-only). */
	dailyCostUsd?: Record<string, number>;
	/** Estimated session cost in USD, accumulated from provider/model price table. */
	costUsd: number;
	/** Cumulative API round-trip time (ms) across all provider calls this session. */
	apiDurationMs: number;
	/** Net code changes attributed to this session (git diff --stat at turn edges). */
	codeChanges: { files: number; added: number; removed: number };
	/** Metered turns and tokens by model (only collected after this field was introduced). */
	modelTotals?: Record<string, { turns: number; tokens: number }>;
}

// Daily maps legitimately grow over long-lived histories, but a usage sidecar
// should never need unbounded allocation. One MiB still leaves room for decades
// of per-day entries while rejecting corrupt/hostile files before JSON.parse.
const MAX_SESSION_USAGE_BYTES = 1024 * 1024;

function emptyUsage(): SessionUsage {
	return {
		input: 0,
		output: 0,
		cacheHit: 0,
		cacheMiss: 0,
		turns: 0,
		context: 0,
		daily: {},
		dailyCostUsd: {},
		costUsd: 0,
		apiDurationMs: 0,
		codeChanges: { files: 0, added: 0, removed: 0 },
	};
}

function usagePath(cwd: string, id: string, home: string): string {
	if (!isValidSessionId(id)) throw new Error("invalid session id");
	return resolveSessionPath(cwd, id, home).replace(/\.jsonl$/, ".usage.json");
}

function readUsageTextBounded(path: string): string | undefined {
	let fd: number | undefined;
	try {
		fd = openSync(path, "r");
		const before = fstatSync(fd);
		if (!before.isFile() || before.size > MAX_SESSION_USAGE_BYTES) return undefined;
		const size = Math.max(0, Math.floor(before.size));
		const buffer = Buffer.alloc(size);
		let offset = 0;
		while (offset < size) {
			const count = readSync(fd, buffer, offset, size - offset, null);
			if (count === 0) break;
			offset += count;
		}
		const after = fstatSync(fd);
		if (offset !== size || after.size !== before.size || after.dev !== before.dev || after.ino !== before.ino) return undefined;
		return buffer.toString("utf8");
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) {
			try { closeSync(fd); } catch { /* best effort */ }
		}
	}
}

function nonNegativeFinite(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function nonNegativeInteger(value: unknown): number {
	return Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : 0;
}

function numericDailyMap(value: unknown): Record<string, number> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	const result: Record<string, number> = {};
	for (const [day, total] of Object.entries(value as Record<string, unknown>)) {
		if (!/^\d{4}-\d{2}-\d{2}$/u.test(day)) continue;
		const safe = nonNegativeFinite(total);
		if (safe !== 0 || total === 0) result[day] = safe;
	}
	return result;
}

function numericModelTotals(value: unknown): Record<string, { turns: number; tokens: number }> {
	const result: Record<string, { turns: number; tokens: number }> = Object.create(null);
	if (!value || typeof value !== "object" || Array.isArray(value)) return result;
	for (const [model, total] of Object.entries(value as Record<string, unknown>)) {
		if (model.length === 0 || model.length > 160 || !/^[A-Za-z0-9_./:@+\-]+$/u.test(model) || model === "__proto__" || model === "constructor") continue;
		if (!total || typeof total !== "object" || Array.isArray(total)) continue;
		const entry = total as Record<string, unknown>;
		const turns = nonNegativeInteger(entry.turns);
		const tokens = nonNegativeFinite(entry.tokens);
		if (turns > 0 || tokens > 0) result[model] = { turns, tokens };
	}
	return result;
}

function parseUsage(raw: string): SessionUsage {
	let o: Partial<SessionUsage>;
	try { o = JSON.parse(raw) as Partial<SessionUsage>; }
	catch { return emptyUsage(); }
	if (!o || typeof o !== "object" || Array.isArray(o)) return emptyUsage();
	const code = o.codeChanges && typeof o.codeChanges === "object" && !Array.isArray(o.codeChanges)
		? o.codeChanges
		: { files: 0, added: 0, removed: 0 };
	return {
		input: nonNegativeFinite(o.input),
		output: nonNegativeFinite(o.output),
		cacheHit: nonNegativeFinite(o.cacheHit),
		cacheMiss: nonNegativeFinite(o.cacheMiss),
		turns: nonNegativeInteger(o.turns),
		context: nonNegativeFinite(o.context),
		daily: numericDailyMap(o.daily),
		dailyCostUsd: numericDailyMap(o.dailyCostUsd),
		costUsd: nonNegativeFinite(o.costUsd),
		modelTotals: numericModelTotals(o.modelTotals),
		apiDurationMs: nonNegativeFinite(o.apiDurationMs),
		codeChanges: {
			files: nonNegativeInteger(code.files),
			added: nonNegativeInteger(code.added),
			removed: nonNegativeInteger(code.removed),
		},
	};
}

export function loadUsage(
	cwd: string,
	id: string,
	home: string = runtimeHome(),
): SessionUsage {
	let path: string;
	try { path = usagePath(cwd, id, home); } catch { return emptyUsage(); }
	if (!existsSync(path)) return emptyUsage();
	const raw = readUsageTextBounded(path);
	return raw === undefined ? emptyUsage() : parseUsage(raw);
}

/**
 * Real current context-token count for the session whose transcript is at
 * `sessionJsonlPath`, read from its `.usage.json` sidecar (the `context` field, which
 * each turn overwrites with the provider's real input-token count). Returns 0 when
 * unknown (no turn has reported usage yet). This lets a fresh process resuming a
 * session feed compaction the REAL count instead of the char estimate, so it does not
 * compact too early (the ~2.5 chars/token estimate over-counts vs real ~3.5).
 */
export function loadContextTokens(sessionJsonlPath: string): number {
	const path = sessionJsonlPath.replace(/\.jsonl$/, ".usage.json");
	if (!existsSync(path)) return 0;
	const raw = readUsageTextBounded(path);
	if (raw === undefined) return 0;
	return parseUsage(raw).context;
}

export function addUsage(
	cwd: string,
	id: string,
	delta: {
		input: number;
		output: number;
		cacheHit?: number;
		cacheMiss?: number;
		context?: number;
		apiDurationMs?: number;
		costUsd?: number;
		codeChanges?: { files: number; added: number; removed: number };
		model?: string;
	},
	home: string = runtimeHome(),
): void {
	try {
		const path = usagePath(cwd, id, home);
		const dir = dirname(path);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		chmodSync(dir, 0o700);
		withDirLock(`${path}.lock`, () => {
			// Usage is an additive read-modify-write aggregate. The complete merge must
			// happen under one cross-process lock; otherwise two resumed processes can
			// both read the same total and the later atomic rename silently discards the
			// earlier turn's tokens/cost/code-change accounting.
			const cur = loadUsage(cwd, id, home);
			const input = nonNegativeFinite(delta.input);
			const output = nonNegativeFinite(delta.output);
			const cacheHit = nonNegativeFinite(delta.cacheHit);
			const cacheMiss = nonNegativeFinite(delta.cacheMiss);
			const context = delta.context === undefined ? cur.context : nonNegativeFinite(delta.context);
			const costUsd = nonNegativeFinite(delta.costUsd);
			const apiDurationMs = nonNegativeFinite(delta.apiDurationMs);
			const codeFiles = nonNegativeInteger(delta.codeChanges?.files);
			const codeAdded = nonNegativeInteger(delta.codeChanges?.added);
			const codeRemoved = nonNegativeInteger(delta.codeChanges?.removed);
			const next: SessionUsage = {
				input: cur.input + input,
				output: cur.output + output,
				cacheHit: cur.cacheHit + cacheHit,
				cacheMiss: cur.cacheMiss + cacheMiss,
				turns: cur.turns + 1,
				// context is the live occupancy, so overwrite with the latest (fall back to
				// the prior value if this turn did not report one).
				context,
				daily: { ...(cur.daily ?? {}) },
				dailyCostUsd: { ...(cur.dailyCostUsd ?? {}) },
				costUsd: cur.costUsd + costUsd,
				modelTotals: { ...(cur.modelTotals ?? {}) },
				apiDurationMs: cur.apiDurationMs + apiDurationMs,
				codeChanges: {
					files: cur.codeChanges.files + codeFiles,
					added: cur.codeChanges.added + codeAdded,
					removed: cur.codeChanges.removed + codeRemoved,
				},
			};
			// Attribute only metered tokens. Legacy usage has no model history and
			// must never be presented as belonging to the currently selected model.
			const model = delta.model;
			if (typeof model === "string" && model.length > 0 && model.length <= 160 &&
				/^[A-Za-z0-9_./:@+\-]+$/u.test(model) && model !== "__proto__" && model !== "constructor" && input + output > 0) {
				const prev = next.modelTotals![model] ?? { turns: 0, tokens: 0 };
				next.modelTotals![model] = { turns: prev.turns + 1, tokens: prev.tokens + input + output };
			}
			const now = new Date();
			const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
			if (Object.keys(next.daily!).length === 0 && cur.input + cur.output > 0) {
				// Preserve pre-daily-accounting totals. Their exact original days were never
				// stored, so the only truthful recoverable date is this migration day.
				next.daily![day] = cur.input + cur.output;
			}
			next.daily![day] = (next.daily![day] ?? 0) + input + output;
			next.dailyCostUsd![day] = (next.dailyCostUsd![day] ?? 0) + costUsd;

			// Atomic + private sidecar replacement. Unique temp names avoid same-process
			// concurrent collisions; 0600 avoids leaking per-session usage/cost metadata
			// when the user's umask is permissive.
			const tmp = `${path}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
			try {
				writeFileSync(tmp, JSON.stringify(next), { encoding: "utf8", mode: 0o600 });
				renameSync(tmp, path);
				chmodSync(path, 0o600);
			} catch (error) {
				try { rmSync(tmp, { force: true }); } catch { /* best effort */ }
				throw error;
			}
		});
	} catch {
		/* best-effort; usage metering is non-critical */
	}
}
/** Estimate session cost in USD for one turn's token usage. */
export function estimateCost(
	providerType: string,
	model: string,
	inputTokens: number,
	outputTokens: number,
	cacheHitTokens = 0,
	cacheMissTokens = 0,
): number {
	return estimateModelCost(
		model,
		inputTokens,
		outputTokens,
		providerType,
		cacheHitTokens,
		cacheMissTokens,
	);
}
