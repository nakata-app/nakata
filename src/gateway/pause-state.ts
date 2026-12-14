// Shared gateway channel pause-state persistence (used by iMessage daemon).

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { atomicWriteFile } from "../utils/atomic-write.ts";
import { exactHandle, gatewayPath, MAX_STATE_BYTES, missingGatewayFile, readGatewayFile, safeJson } from "./security.ts";

function saveJsonBestEffort(path: string, data: unknown): boolean {
	try {
		const target = gatewayPath(path);
		const serialized = JSON.stringify(data);
		if (typeof serialized !== "string" || Buffer.byteLength(serialized) + 1 > MAX_STATE_BYTES) return false;
		safeJson(serialized);
		try {
			readGatewayFile(target, MAX_STATE_BYTES);
		} catch (err) {
			if (!missingGatewayFile(err)) throw err;
		}
		mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
		atomicWriteFile(target, `${serialized}\n`);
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
		!parsed.every((value) => typeof value === "string" && exactHandle(value) === value)
	) {
		throw new Error(`gateway pause state ${path} must be a string array`);
	}
	return new Set(parsed as string[]);
}

/** Persist the paused set. */
export function savePaused(path: string, paused: Set<string>): boolean {
	if ([...paused].some((value) => typeof value !== "string" || exactHandle(value) !== value)) return false;
	return saveJsonBestEffort(path, [...paused]);
}
