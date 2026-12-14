import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { GatewayResponse } from "./types.ts";
import { atomicWriteFile } from "../utils/atomic-write.ts";
import { gatewayPath, MAX_STATE_BYTES, readGatewayFile, safeJson, hasControl } from "./security.ts";
import { withDirLock } from "../utils/dir-lock.ts";

interface StoredConversation { profile: string; sessionId: string; updatedAt: string }
interface StoredResult { response: GatewayResponse; createdAt: string }
interface StoreData {
	version: 1;
	conversations: Record<string, StoredConversation>;
	results: Record<string, StoredResult>;
}

const OPAQUE_KEY = /^[0-9a-f]{64}$/;

function emptyStore(): StoreData {
	return { version: 1, conversations: {}, results: {} };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function timestamp(value: unknown, field: string): string {
	if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
		throw new Error(`gateway state invalid ${field}`);
	}
	return value;
}

function boundedString(value: unknown, field: string, max: number, allowEmpty = false): string {
	if (typeof value !== "string" || (!allowEmpty && !value) || Buffer.byteLength(value) > max || hasControl(value, allowEmpty)) {
		throw new Error(`gateway state invalid ${field}`);
	}
	return value;
}

function storedResponse(value: unknown, field: string): GatewayResponse {
	if (!isRecord(value)) throw new Error(`gateway state invalid ${field}`);
	if (typeof value.ok !== "boolean" || typeof value.cached !== "boolean") {
		throw new Error(`gateway state invalid ${field}`);
	}
	const result = boundedString(value.result, `${field}.result`, 1_000_000, true);
	const sessionId = boundedString(value.sessionId, `${field}.sessionId`, 500, true);
	const profile = boundedString(value.profile, `${field}.profile`, 64);
	if (value.error !== undefined && (typeof value.error !== "string" || hasControl(value.error, true))) {
		throw new Error(`gateway state invalid ${field}.error`);
	}
	return {
		ok: value.ok,
		result,
		sessionId,
		profile,
		cached: value.cached,
		...(typeof value.error === "string" ? { error: value.error.slice(0, 20_000) } : {}),
	};
}

function parseStore(value: unknown): StoreData {
	if (!isRecord(value) || value.version !== 1) {
		throw new Error("gateway state invalid root/version");
	}
	if (!isRecord(value.conversations) || !isRecord(value.results)) {
		throw new Error("gateway state invalid collections");
	}
	const conversations: Record<string, StoredConversation> = {};
	for (const [key, entry] of Object.entries(value.conversations)) {
		if (!OPAQUE_KEY.test(key) || !isRecord(entry)) {
			throw new Error("gateway state invalid conversation entry");
		}
		conversations[key] = {
			profile: boundedString(entry.profile, `conversations.${key}.profile`, 64),
			sessionId: boundedString(entry.sessionId, `conversations.${key}.sessionId`, 500),
			updatedAt: timestamp(entry.updatedAt, `conversations.${key}.updatedAt`),
		};
	}
	const results: Record<string, StoredResult> = {};
	for (const [key, entry] of Object.entries(value.results)) {
		if (!OPAQUE_KEY.test(key) || !isRecord(entry)) {
			throw new Error("gateway state invalid result entry");
		}
		results[key] = {
			response: storedResponse(entry.response, `results.${key}.response`),
			createdAt: timestamp(entry.createdAt, `results.${key}.createdAt`),
		};
	}
	return { version: 1, conversations, results };
}

export function opaqueKey(...parts: string[]): string {
	return createHash("sha256").update(parts.join("\0")).digest("hex");
}

export class GatewayStore {
	constructor(
		private readonly path: string,
		private readonly maxResults = 2000,
		private readonly lockTimeoutMs = 5_000,
	) {
		if (!Number.isSafeInteger(maxResults) || maxResults < 1) {
			throw new Error("gateway store maxResults must be a positive safe integer");
		}
		if (!Number.isSafeInteger(lockTimeoutMs) || lockTimeoutMs < 0) {
			throw new Error("gateway store lock timeout must be a non-negative safe integer");
		}
	}

	private load(path = this.path): StoreData {
		let parsed: unknown;
		try {
			const file = readGatewayFile(path, MAX_STATE_BYTES);
			parsed = safeJson(file.text);
			const data = parseStore(parsed);
			if ((file.mode & 0o077) !== 0) throw new Error("gateway state must be private");
			return data;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyStore();
			throw new Error(
				`gateway state unreadable ${this.path}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	// Always re-read from disk: another process may have committed since this
	// instance's last read, and there is no long-lived in-memory copy to serve
	// stale data from. Cheap for the low-traffic personal-daemon workload this
	// store is built for.
	getSession(conversationKey: string, profile: string): string | undefined {
		if (!OPAQUE_KEY.test(conversationKey)) return undefined;
		const value = this.load().conversations[conversationKey];
		return value?.profile === profile ? value.sessionId : undefined;
	}

	getResult(requestKey: string): GatewayResponse | undefined {
		if (!OPAQUE_KEY.test(requestKey)) return undefined;
		return this.load().results[requestKey]?.response;
	}

	commit(conversationKey: string, requestKey: string, response: GatewayResponse): void {
		if (!OPAQUE_KEY.test(conversationKey) || !OPAQUE_KEY.test(requestKey)) {
			throw new Error("gateway store keys must be opaque SHA-256 keys");
		}
		const path = gatewayPath(this.path);
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		gatewayPath(path);
		withDirLock(
			`${path}.lock`,
			() => {
				const data = this.load(path);
				const now = new Date().toISOString();
				if (response.sessionId) {
					data.conversations[conversationKey] = {
						profile: response.profile,
						sessionId: response.sessionId,
						updatedAt: now,
					};
				}
				data.results[requestKey] = {
					response: { ...storedResponse(response, "commit.response"), cached: false },
					createdAt: now,
				};
				const keys = Object.keys(data.results);
				if (keys.length > this.maxResults) {
					keys.sort((a, b) => data.results[a].createdAt.localeCompare(data.results[b].createdAt));
					for (const key of keys.slice(0, keys.length - this.maxResults)) delete data.results[key];
				}
				const serialized = `${JSON.stringify(data, null, 2)}\n`;
				if (Buffer.byteLength(serialized) > MAX_STATE_BYTES) throw new Error("gateway state too large");
				atomicWriteFile(path, serialized);
			},
			this.lockTimeoutMs,
		);
	}
}
