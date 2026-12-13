import { existsSync, lstatSync } from "node:fs";
import { createHash } from "node:crypto";

const SAFE_STORAGE_ID = /^[A-Za-z0-9._-]{1,220}$/;

/** Preserve ordinary UUID/hex-style Wire ids; hash anything that could be a path. */
export function wireStorageKey(id: string): string {
	return SAFE_STORAGE_ID.test(id)
		? id
		: `id-${createHash("sha256").update(id).digest("hex")}`;
}

/** Fail closed before a persistence operation can traverse a symlinked store path. */
export function assertWireStorePathsSafe(label: string, ...paths: string[]): void {
	for (const path of paths) {
		if (existsSync(path) && lstatSync(path).isSymbolicLink()) {
			throw new Error(`${label} refuses symlink: ${path}`);
		}
	}
}
