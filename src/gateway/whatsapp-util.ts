// Shared gateway-channel helpers (WhatsApp image/free-image/personal/credits,
// iMessage): sending, and local JSON persistence.

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { atomicWriteFile } from "../utils/atomic-write.ts";

import { exactChatJid, exactHandle, gatewayPath, MAX_STATE_BYTES, missingGatewayFile, readGatewayFile, safeJson } from "./security.ts";

const SEND_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000];

/** Send a WhatsApp message with bounded retries. */
export async function safeSend(
	sock: { sendMessage(jid: string, content: unknown): Promise<unknown> },
	jid: string,
	content: unknown,
): Promise<boolean> {
	for (let attempt = 0; ; attempt++) {
		try {
			await sock.sendMessage(jid, content);
			return true;
		} catch (err) {
			if (attempt >= SEND_RETRY_DELAYS_MS.length) {
				const message = err instanceof Error ? err.message : String(err);
				console.error(
					`safeSend: gave up sending to ${jid} after ${attempt + 1} attempts: ${message}`,
				);
				return false;
			}
			await new Promise((resolvePromise) =>
				setTimeout(resolvePromise, SEND_RETRY_DELAYS_MS[attempt]),
			);
		}
	}
}

/** Read + shape-check non-security-critical JSON. */
export function loadJsonBestEffort<T>(
	path: string,
	fallback: T,
	parse: (raw: unknown) => T,
	legacyArchiveKeys = false,
): T {
	try {
		return parse(safeJson(readGatewayFile(path, MAX_STATE_BYTES).text, legacyArchiveKeys));
	} catch {
		return fallback;
	}
}

/** Persist JSON atomically. Returns false rather than crashing the daemon on I/O failure. */
export function saveJsonBestEffort(path: string, data: unknown): boolean {
	try {
		const target = gatewayPath(path);
		const serialized = JSON.stringify(data);
		if (typeof serialized !== "string" || Buffer.byteLength(serialized) + 1 > MAX_STATE_BYTES) return false;
		safeJson(serialized);
		try { readGatewayFile(target, MAX_STATE_BYTES); } catch (err) { if (!missingGatewayFile(err)) throw err; }
		mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
		atomicWriteFile(target, serialized + "\n");
		return true;
	} catch {
		return false;
	}
}

/** Pause/mute state is a user safety control. Missing means first run, but an
 * existing malformed file must not be interpreted as "nobody is paused". */
export function loadPaused(path: string): Set<string> {
	let parsed: unknown;
	try {
		parsed = safeJson(readGatewayFile(path, MAX_STATE_BYTES).text);
	} catch (err) {
		if (missingGatewayFile(err)) return new Set();
		throw new Error(
			`cannot parse gateway pause state ${path}: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	if (
		!Array.isArray(parsed) ||
		!parsed.every((value) => typeof value === "string" && (exactChatJid(value) || exactHandle(value) === value))
	) {
		throw new Error(`gateway pause state ${path} must be a string array`);
	}
	return new Set(parsed as string[]);
}

/** Persist the paused set. */
export function savePaused(path: string, paused: Set<string>): boolean {
	if ([...paused].some((value) => typeof value !== "string" || (!exactChatJid(value) && exactHandle(value) !== value))) return false;
	return saveJsonBestEffort(path, [...paused]);
}
