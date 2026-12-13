import { lstatSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile } from "../../utils/atomic-write.ts";

function lstat(path: string): ReturnType<typeof lstatSync> | undefined {
	try {
		return lstatSync(path);
	} catch {
		return undefined;
	}
}

/** Resolve a private state directory without following symlinked path segments. */
function trustedDirectory(
	home: string,
	segments: readonly string[],
	create: boolean,
): string | null {
	let current = home;
	for (const segment of segments) {
		current = join(current, segment);
		let stat = lstat(current);
		if (!stat) {
			if (!create) return null;
			try {
				mkdirSync(current, { mode: 0o700 });
				stat = lstat(current);
			} catch {
				return null;
			}
		}
		if (!stat?.isDirectory() || stat.isSymbolicLink()) return null;
	}
	return current;
}

/** Read a private UTF-8 state file only when every owned directory and the leaf
 * are real filesystem objects rather than symlinks. */
export function readPrivateUtf8(
	home: string,
	directories: readonly string[],
	file: string,
	maxBytes?: number,
): string | null {
	const dir = trustedDirectory(home, directories, false);
	if (!dir) return null;
	const path = join(dir, file);
	const leaf = lstat(path);
	if (!leaf || leaf.isSymbolicLink() || !leaf.isFile()) return null;
	if (
		maxBytes !== undefined &&
		Number.isFinite(maxBytes) &&
		leaf.size > Math.max(0, Math.floor(maxBytes))
	) {
		return null;
	}
	try {
		return readFileSync(path, "utf8");
	} catch {
		return null;
	}
}

/** Return mtime for a trusted private state leaf, or null for missing/untrusted
 * state. Never follows a symlink merely to decide refresh policy. */
export function privateMtimeMs(
	home: string,
	directories: readonly string[],
	file: string,
): number | null {
	const dir = trustedDirectory(home, directories, false);
	if (!dir) return null;
	const path = join(dir, file);
	const leaf = lstat(path);
	if (!leaf || leaf.isSymbolicLink() || !leaf.isFile()) return null;
	try {
		return statSync(path).mtimeMs;
	} catch {
		return null;
	}
}

/** Write private state through an owned real directory chain. The leaf itself
 * may be a symlink: atomicWriteFile renames a private sibling over it instead
 * of following it, preserving the target while repairing the state leaf. */
export function writePrivateUtf8(
	home: string,
	directories: readonly string[],
	file: string,
	content: string,
): boolean {
	const dir = trustedDirectory(home, directories, true);
	if (!dir) return false;
	try {
		atomicWriteFile(join(dir, file), content, { replaceSymlink: true });
		return true;
	} catch {
		return false;
	}
}
