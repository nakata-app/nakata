import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { accountGatewayBaseUrl } from "../account/service.ts";
import { getValidAccessToken } from "../auth/store.ts";
import { runtimeHome } from "../profile/runtime.ts";
import { atomicWriteFile } from "../utils/atomic-write.ts";
import { withDirLock } from "../utils/dir-lock.ts";
import {
	readResearchExperiences,
	researchDir,
	type ResearchExperience,
} from "./experience.ts";

const BATCH_SIZE = 50;
const DEFAULT_TIMEOUT_MS = 2500;

interface UploadState {
	version: 1;
	cursor: number;
	lastAttemptAt?: string;
	lastSuccessAt?: string;
	lastError?: string;
}
export interface ResearchUploadStats {
	total: number;
	uploaded: number;
	pending: number;
	lastAttemptAt?: string;
	lastSuccessAt?: string;
	lastError?: string;
}

export interface ResearchUploadResult {
	status: "idle" | "uploaded" | "auth_required" | "failed";
	uploaded: number;
	pending: number;
	batches: number;
	error?: string;
}

function statePath(home: string): string {
	return join(researchDir(home), "upload-state.json");
}

function lockPath(home: string): string {
	return join(researchDir(home), ".upload-state.lock");
}

function readState(home: string): UploadState {
	try {
		const raw = JSON.parse(readFileSync(statePath(home), "utf8")) as Partial<UploadState>;
		if (raw.version === 1 && Number.isSafeInteger(raw.cursor) && (raw.cursor ?? -1) >= 0) {
			return {
				version: 1,
				cursor: raw.cursor!,
				...(typeof raw.lastAttemptAt === "string" ? { lastAttemptAt: raw.lastAttemptAt } : {}),
				...(typeof raw.lastSuccessAt === "string" ? { lastSuccessAt: raw.lastSuccessAt } : {}),
				...(typeof raw.lastError === "string" ? { lastError: raw.lastError } : {}),
			};
		}
	} catch { /* missing/corrupt state starts from zero */ }
	return { version: 1, cursor: 0 };
}

function writeState(home: string, next: UploadState): void {
	mkdirSync(researchDir(home), { recursive: true, mode: 0o700 });
	atomicWriteFile(statePath(home), JSON.stringify(next, null, 2) + "\n");
}

function updateState(home: string, mutate: (current: UploadState) => UploadState): UploadState {
	return withDirLock(lockPath(home), () => {
		const current = readState(home);
		const next = mutate(current);
		writeState(home, next);
		return next;
	});
}
function batchId(rows: readonly ResearchExperience[]): string {
	return createHash("sha256")
		.update("nakata-research-v1\n")
		.update(rows.map((row) => row.recordId).join("\n"))
		.digest("hex");
}

function boundedCursor(home: string, total: number): number {
	return Math.min(readState(home).cursor, total);
}

export function researchUploadStats(home: string = runtimeHome()): ResearchUploadStats {
	const rows = readResearchExperiences(home);
	const state = readState(home);
	const uploaded = Math.min(state.cursor, rows.length);
	return {
		total: rows.length,
		uploaded,
		pending: Math.max(0, rows.length - uploaded),
		...(state.lastAttemptAt ? { lastAttemptAt: state.lastAttemptAt } : {}),
		...(state.lastSuccessAt ? { lastSuccessAt: state.lastSuccessAt } : {}),
		...(state.lastError ? { lastError: state.lastError } : {}),
	};
}
export async function uploadResearchPending(opts: {
	home?: string;
	maxBatches?: number;
	timeoutMs?: number;
	fetchImpl?: typeof fetch;
} = {}): Promise<ResearchUploadResult> {
	const home = opts.home ?? runtimeHome();
	const fetchImpl = opts.fetchImpl ?? fetch;
	const maxBatches = Math.max(1, Math.min(10, opts.maxBatches ?? 2));
	const timeoutMs = Math.max(250, Math.min(10_000, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS));
	const rows = readResearchExperiences(home);
	let cursor = boundedCursor(home, rows.length);
	if (cursor >= rows.length) {
		return { status: "idle", uploaded: 0, pending: 0, batches: 0 };
	}

	const token = await getValidAccessToken({ home });
	if (!token) {
		return {
			status: "auth_required",
			uploaded: 0,
			pending: rows.length - cursor,
			batches: 0,
		};
	}

	const base = accountGatewayBaseUrl(home).replace(/\/$/, "");
	let uploaded = 0;
	let batches = 0;
	while (cursor < rows.length && batches < maxBatches) {
		const batch = rows.slice(cursor, cursor + BATCH_SIZE);
		const id = batchId(batch);
		const attemptedAt = new Date().toISOString();
		updateState(home, (s) => ({
			...s,
			lastAttemptAt: attemptedAt,
			lastError: undefined,
		}));

		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		let response: Response;
		try {
			response = await fetchImpl(base + "/research/ingest", {
				method: "POST",
				headers: {
					authorization: "Bearer " + token,
					"content-type": "application/json",
				},
				body: JSON.stringify({
					schema_version: 1,
					consent_version: 1,
					batch_id: id,
					records: batch,
				}),
				signal: controller.signal,
			});
		} catch (error) {
			clearTimeout(timer);
			const message = error instanceof Error ? error.message : String(error);
			updateState(home, (s) => ({
				...s,
				lastAttemptAt: attemptedAt,
				lastError: message.slice(0, 240),
			}));
			return {
				status: "failed",
				uploaded,
				pending: rows.length - cursor,
				batches,
				error: message,
			};
		}
		clearTimeout(timer);

		if (response.status === 401) {
			updateState(home, (s) => ({
				...s,
				lastAttemptAt: attemptedAt,
				lastError: "authentication required",
			}));
			return {
				status: "auth_required",
				uploaded,
				pending: rows.length - cursor,
				batches,
			};
		}
		if (!response.ok) {
			const message = "research upload HTTP " + response.status;
			updateState(home, (s) => ({
				...s,
				lastAttemptAt: attemptedAt,
				lastError: message,
			}));
			return {
				status: "failed",
				uploaded,
				pending: rows.length - cursor,
				batches,
				error: message,
			};
		}

		const expectedNext = cursor + batch.length;
		const successAt = new Date().toISOString();
		const state = updateState(home, (s) => ({
			...s,
			cursor: Math.max(s.cursor, expectedNext),
			lastAttemptAt: attemptedAt,
			lastSuccessAt: successAt,
			lastError: undefined,
		}));
		cursor = Math.min(state.cursor, rows.length);
		uploaded += batch.length;
		batches++;
	}
	return {
		status: uploaded > 0 ? "uploaded" : "idle",
		uploaded,
		pending: Math.max(0, rows.length - cursor),
		batches,
	};
}

export function purgeResearchUploadState(home: string = runtimeHome()): boolean {
	const path = statePath(home);
	if (!existsSync(path)) return false;
	rmSync(path, { force: true });
	return true;
}
