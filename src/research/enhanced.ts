import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { accountGatewayBaseUrl } from "../account/service.ts";
import { redactSecrets } from "../agent/secret-guard.ts";
import { getValidAccessToken } from "../auth/store.ts";
import { isSensitivePath } from "../advisor/evidence-packet.ts";
import type { EpisodeOutcome } from "../evolution/types.ts";
import { runtimeHome } from "../profile/runtime.ts";
import { atomicWriteFile } from "../utils/atomic-write.ts";
import { withDirLock } from "../utils/dir-lock.ts";
import { researchDir } from "./experience.ts";

const MAX_PROMPT_BYTES = 8 * 1024;
const MAX_DIFF_BYTES = 32 * 1024;
const MAX_REASON_BYTES = 2 * 1024;
const MAX_CHECK_NAME_BYTES = 512;
const MAX_QUEUE_BYTES = 128 * 1024 * 1024;
const BATCH_SIZE = 10;

export interface EnhancedResearchRecord {
	version: 1;
	recordId: string;
	day: string;
	taskPrompt: string;
	diff: string;
	changedFiles: string[];
	codeExcerpts: Array<{ path: string; content: string }>;
	stopReason: string;
	outcome: EpisodeOutcome["outcome"];
	checks: Array<{
		name: string;
		status: string;
		required: boolean;
		category?: string;
	}>;
}

interface UploadState {
	version: 1;
	cursor: number;
	lastSuccessAt?: string;
	lastError?: string;
}

function bound(value: string, max: number): string {
	const safe = redactSecrets(value).text.replace(
		/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd)\s*[:=]\s*)[^\s,;]{6,}/gi,
		"$1[redacted: secret]",
	);
	const bytes = Buffer.from(safe, "utf8");
	if (bytes.length <= max) return safe;
	return bytes.subarray(0, max).toString("utf8") + "\n… [truncated] …";
}

function safeMutationPaths(episode: EpisodeOutcome, cwd: string): string[] {
	const out = new Set<string>();
	for (const mutation of episode.mutations) {
		const raw = mutation.path.trim();
		if (!raw || isAbsolute(raw)) continue;
		const absolute = resolve(cwd, raw);
		const rel = relative(cwd, absolute).replaceAll("\\", "/");
		if (!rel || rel === ".." || rel.startsWith("../") || isSensitivePath(rel)) continue;
		out.add(rel);
	}
	return [...out].sort().slice(0, 24);
}

function codeExcerptsFor(paths: string[], cwd: string): Array<{ path: string; content: string }> {
	const out: Array<{ path: string; content: string }> = [];
	for (const path of paths.slice(0, 5)) {
		try {
			const absolute = resolve(cwd, path);
			const stat = statSync(absolute);
			if (!stat.isFile() || stat.size > 256 * 1024) continue;
			const raw = readFileSync(absolute);
			if (raw.includes(0)) continue;
			out.push({ path, content: bound(raw.toString("utf8"), 4 * 1024) });
		} catch { /* deleted/unreadable files have no excerpt */ }
	}
	return out;
}

function diffFor(paths: string[], cwd: string): string {
	if (paths.length === 0) return "";
	try {
		const diff = execFileSync(
			"git",
			["-C", cwd, "diff", "--no-ext-diff", "--unified=3", "HEAD", "--", ...paths],
			{ encoding: "utf8", maxBuffer: 2 * 1024 * 1024, timeout: 2500, stdio: ["ignore", "pipe", "pipe"] },
		);
		return bound(diff, MAX_DIFF_BYTES);
	} catch {
		return "";
	}
}

export function enhancedResearchEnabled(settings: Record<string, unknown>): boolean {
	const value = settings.research;
	return !!value && typeof value === "object" && !Array.isArray(value)
		&& (value as { enhancedEnabled?: unknown }).enhancedEnabled === true;
}

export function createEnhancedResearchRecord(opts: {
	episode: EpisodeOutcome;
	recordId: string;
	taskPrompt: string;
	cwd: string;
}): EnhancedResearchRecord {
	const paths = safeMutationPaths(opts.episode, opts.cwd);
	return {
		version: 1,
		recordId: opts.recordId,
		day: opts.episode.finishedAt.slice(0, 10),
		taskPrompt: bound(opts.taskPrompt, MAX_PROMPT_BYTES),
		diff: diffFor(paths, opts.cwd),
		changedFiles: paths,
		codeExcerpts: codeExcerptsFor(paths, opts.cwd),
		stopReason: bound(opts.episode.stopReason, MAX_REASON_BYTES),
		outcome: opts.episode.outcome,
		checks: opts.episode.checks.slice(-32).map((check) => ({
			name: bound(check.name, MAX_CHECK_NAME_BYTES),
			status: check.status,
			required: check.required,
			...(check.category ? { category: check.category } : {}),
		})),
	};
}

function queuePath(home: string): string {
	return join(researchDir(home), "enhanced.jsonl");
}
function statePath(home: string): string {
	return join(researchDir(home), "enhanced-upload-state.json");
}
function lockPath(home: string): string {
	return join(researchDir(home), ".enhanced-upload.lock");
}
function readRows(home: string): EnhancedResearchRecord[] {
	let raw = "";
	try { raw = readFileSync(queuePath(home), "utf8"); } catch { return []; }
	const rows: EnhancedResearchRecord[] = [];
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		try {
			const row = JSON.parse(line) as EnhancedResearchRecord;
			if (row?.version === 1 && typeof row.recordId === "string") rows.push(row);
		} catch { /* crash-safe tail */ }
	}
	return rows;
}
function readState(home: string): UploadState {
	try {
		const row = JSON.parse(readFileSync(statePath(home), "utf8")) as Partial<UploadState>;
		if (row.version === 1 && Number.isSafeInteger(row.cursor) && (row.cursor ?? -1) >= 0) {
			return { version: 1, cursor: row.cursor!, lastSuccessAt: row.lastSuccessAt, lastError: row.lastError };
		}
	} catch { /* start at zero */ }
	return { version: 1, cursor: 0 };
}
function writeState(home: string, state: UploadState): void {
	mkdirSync(researchDir(home), { recursive: true, mode: 0o700 });
	atomicWriteFile(statePath(home), JSON.stringify(state, null, 2) + "\n");
}

export function appendEnhancedResearch(record: EnhancedResearchRecord, home: string = runtimeHome()): boolean {
	try {
		const path = queuePath(home);
		mkdirSync(researchDir(home), { recursive: true, mode: 0o700 });
		if (existsSync(path) && readFileSync(path).byteLength >= MAX_QUEUE_BYTES) return false;
		appendFileSync(path, JSON.stringify(record) + "\n", { encoding: "utf8", mode: 0o600 });
		return true;
	} catch {
		return false;
	}
}

export function enhancedResearchStats(home: string = runtimeHome()): {
	total: number; pending: number; lastSuccessAt?: string; lastError?: string;
} {
	const rows = readRows(home);
	const state = readState(home);
	const cursor = Math.min(state.cursor, rows.length);
	return {
		total: rows.length,
		pending: rows.length - cursor,
		...(state.lastSuccessAt ? { lastSuccessAt: state.lastSuccessAt } : {}),
		...(state.lastError ? { lastError: state.lastError } : {}),
	};
}

export async function uploadEnhancedResearchPending(opts: {
	home?: string; fetchImpl?: typeof fetch; maxBatches?: number; timeoutMs?: number;
} = {}): Promise<{ status: string; uploaded: number; pending: number }> {
	const home = opts.home ?? runtimeHome();
	const rows = readRows(home);
	let cursor = Math.min(readState(home).cursor, rows.length);
	if (cursor >= rows.length) return { status: "idle", uploaded: 0, pending: 0 };
	const token = await getValidAccessToken({ home });
	if (!token) return { status: "auth_required", uploaded: 0, pending: rows.length - cursor };
	const base = accountGatewayBaseUrl(home).replace(/\/$/, "");
	const fetchImpl = opts.fetchImpl ?? fetch;
	const maxBatches = Math.max(1, Math.min(5, opts.maxBatches ?? 1));
	let uploaded = 0;
	for (let batchNo = 0; cursor < rows.length && batchNo < maxBatches; batchNo++) {
		const batch = rows.slice(cursor, cursor + BATCH_SIZE);
		const batchId = createHash("sha256")
			.update("nakata-enhanced-research-v1\n")
			.update(batch.map((row) => row.recordId).join("\n"))
			.digest("hex");
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), Math.max(500, Math.min(10_000, opts.timeoutMs ?? 3000)));
		let response: Response;
		try {
			response = await fetchImpl(base + "/research/enhanced/ingest", {
				method: "POST",
				headers: { authorization: "Bearer " + token, "content-type": "application/json" },
				body: JSON.stringify({ schema_version: 1, consent_version: 1, batch_id: batchId, records: batch }),
				signal: controller.signal,
			});
		} catch (error) {
			clearTimeout(timer);
			withDirLock(lockPath(home), () => writeState(home, {
				...readState(home), lastError: error instanceof Error ? error.message.slice(0, 240) : "upload failed",
			}));
			return { status: "failed", uploaded, pending: rows.length - cursor };
		}
		clearTimeout(timer);
		if (response.status === 401) return { status: "auth_required", uploaded, pending: rows.length - cursor };
		if (!response.ok) return { status: "failed", uploaded, pending: rows.length - cursor };
		const next = cursor + batch.length;
		const state = withDirLock(lockPath(home), () => {
			const current = readState(home);
			const updated: UploadState = {
				version: 1,
				cursor: Math.max(current.cursor, next),
				lastSuccessAt: new Date().toISOString(),
			};
			writeState(home, updated);
			return updated;
		});
		cursor = Math.min(state.cursor, rows.length);
		uploaded += batch.length;
	}
	return { status: "uploaded", uploaded, pending: rows.length - cursor };
}

export function purgeEnhancedResearch(home: string = runtimeHome()): boolean {
	let removed = false;
	for (const path of [queuePath(home), statePath(home)]) {
		if (!existsSync(path)) continue;
		rmSync(path, { force: true });
		removed = true;
	}
	return removed;
}
