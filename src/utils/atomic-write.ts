import { randomBytes } from "node:crypto";
import {
	closeSync,
	constants,
	fchmodSync,
	fsyncSync,
	lstatSync,
	openSync,
	readlinkSync,
	renameSync,
	statSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { assertNoSymlinkAncestors } from "./private-path.ts";

export interface AtomicWriteOptions {
	/**
	 * Opt-in for best-effort local preference stores that intentionally repair a
	 * pre-existing leaf symlink by atomically renaming a newly created 0600
	 * regular file over the symlink entry (without following its target).
	 * Ancestor directories are still strictly checked for symlinks, and
	 * non-regular non-symlink targets are always refused. Defaults to `false`.
	 */
	replaceSymlink?: boolean;
}

/**
 * Rewrite only an ancestor segment that is the exact Svelka -> Nakata sibling
 * compatibility symlink (`<dir>/.svelka` -> real non-symlink `<dir>/.nakata`
 * owned by the current user). Never rewrites the target leaf or any other link,
 * so foreign, dangling, or chained symlinks remain intact and fail closed.
 */
function canonicalizeNakataAliasAncestors(resolvedPath: string): string {
	const parts: string[] = [basename(resolvedPath)];
	let current = dirname(resolvedPath);
	while (true) {
		const parent = dirname(current);
		if (parent === current) break;
		const name = basename(current);
		if (name === ".svelka") {
			const stat = lstatSync(current, { throwIfNoEntry: false });
			if (stat?.isSymbolicLink()) {
				const sibling = join(parent, ".nakata");
				const target = lstatSync(sibling, { throwIfNoEntry: false });
				const ownedByUser =
					typeof process.getuid !== "function" ||
					(stat.uid === target?.uid && target.uid === process.getuid());
				if (target && !target.isSymbolicLink() && target.isDirectory() && ownedByUser) {
					try {
						if (resolve(parent, readlinkSync(current)) === sibling) {
							parts.push(".nakata");
							current = parent;
							continue;
						}
					} catch {
						// Fail closed: keep ".svelka" so assertNoSymlinkAncestors refuses it.
					}
				}
			}
		}
		parts.push(name);
		current = parent;
	}
	return join(current, ...parts.reverse());
}

function assertSafeParent(parent: string): void {
	assertNoSymlinkAncestors(parent, "atomicWriteFile");
	const stat = lstatSync(parent);
	if (stat.isSymbolicLink()) {
		// Only root-owned Darwin system aliases (/tmp, /var, /etc) survive
		// assertNoSymlinkAncestors; re-verify to narrow any TOCTOU window.
		assertNoSymlinkAncestors(parent, "atomicWriteFile");
		if (!statSync(parent).isDirectory()) {
			throw new Error(`atomicWriteFile parent is not a directory: ${parent}`);
		}
		return;
	}
	if (!stat.isDirectory()) {
		throw new Error(`atomicWriteFile parent is not a directory: ${parent}`);
	}
}

function assertSafeTarget(target: string, rawPath: string, replaceSymlink: boolean): void {
	const existing = lstatSync(target, { throwIfNoEntry: false });
	if (!existing) return;
	if (existing.isSymbolicLink()) {
		if (!replaceSymlink) {
			throw new Error(`Refusing to overwrite symlink or non-regular file: ${rawPath}`);
		}
		return;
	}
	if (!existing.isFile()) {
		throw new Error(`Refusing to overwrite symlink or non-regular file: ${rawPath}`);
	}
}

/** Replace a private state file only after its complete contents are written.
 * The caller owns directory creation and serialization. */
export function atomicWriteFile(
	path: string,
	content: string,
	options?: AtomicWriteOptions,
): void {
	if (typeof path !== "string" || path.length === 0 || path.includes("\0")) {
		throw new Error("atomicWriteFile refuses empty path or NUL byte");
	}
	const resolved = canonicalizeNakataAliasAncestors(resolve(path));
	const parent = dirname(resolved);
	const replaceSymlink = options?.replaceSymlink === true;

	assertSafeParent(parent);
	assertSafeTarget(resolved, path, replaceSymlink);
	if (!replaceSymlink) {
		assertNoSymlinkAncestors(resolved, "atomicWriteFile");
	}

	const temporary = `${resolved}.${randomBytes(12).toString("hex")}.tmp`;
	const flags =
		constants.O_WRONLY |
		constants.O_CREAT |
		constants.O_EXCL |
		(constants.O_NOFOLLOW ?? 0);

	let fd: number | undefined;
	let created = false;
	let renamed = false;
	try {
		fd = openSync(temporary, flags, 0o600);
		created = true;
		try {
			fchmodSync(fd, 0o600);
			const payload = Buffer.from(content, "utf8");
			let offset = 0;
			while (offset < payload.length) {
				const written = writeSync(fd, payload, offset, payload.length - offset);
				if (written <= 0) {
					throw new Error(`atomicWriteFile short write on ${temporary}`);
				}
				offset += written;
			}
			fsyncSync(fd);
		} finally {
			closeSync(fd);
			fd = undefined;
		}

		assertSafeParent(parent);
		assertSafeTarget(resolved, path, replaceSymlink);
		if (!replaceSymlink) {
			assertNoSymlinkAncestors(resolved, "atomicWriteFile");
		}
		renameSync(temporary, resolved);
		renamed = true;
	} finally {
		if (fd !== undefined) {
			try { closeSync(fd); } catch { /* best effort */ }
		}
		if (created && !renamed) {
			try { unlinkSync(temporary); } catch { /* best effort */ }
		}
	}
}
