import {
	existsSync,
	lstatSync,
	mkdirSync,
	realpathSync,
	renameSync,
	symlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join, } from "node:path";

export const NAKATA_STATE_DIR = ".nakata";
export const LEGACY_SVELKA_STATE_DIR = ".svelka";

export type NakataStorageMigrationStatus =
	| "already-migrated"
	| "migrated"
	| "created"
	| "alias-created"
	| "conflict"
	| "alias-failed";

export interface NakataStorageMigrationResult {
	status: NakataStorageMigrationStatus;
	primary: string;
	legacy: string;
	error?: string;
}

export function nakataStateHome(home: string = homedir()): string {
	return join(home, NAKATA_STATE_DIR);
}

export function legacySvelkaStateHome(home: string = homedir()): string {
	return join(home, LEGACY_SVELKA_STATE_DIR);
}

function isDirectory(path: string): boolean {
	try {
		return lstatSync(path).isDirectory();
	} catch {
		return false;
	}
}

function legacyPointsAtPrimary(legacy: string, primary: string): boolean {
	try {
		return realpathSync(legacy) === realpathSync(primary);
	} catch {
		return false;
	}
}

function createLegacyAlias(legacy: string, primary: string): void {
	if (process.platform === "win32") {
		symlinkSync(primary, legacy, "junction");
		return;
	}
	// Keep the link relocatable within the home directory.
	symlinkSync(basename(primary), legacy, "dir");
}

/**
 * Promote ~/.nakata to the canonical user-state namespace without losing an
 * existing ~/.svelka install. The simple legacy-only case is an atomic rename,
 * followed by a compatibility alias so older binaries keep seeing the same
 * bytes. If both real directories already exist we refuse to merge silently;
 * choosing between divergent state trees is a user/data decision.
 */
export function ensureNakataHomeStorage(
	home: string = homedir(),
): NakataStorageMigrationResult {
	const primary = nakataStateHome(home);
	const legacy = legacySvelkaStateHome(home);
	const primaryExists = existsSync(primary);
	const legacyExists = existsSync(legacy);

	if (primaryExists) {
		if (!isDirectory(primary)) {
			return { status: "conflict", primary, legacy, error: `${primary} is not a directory` };
		}
		if (!legacyExists) {
			try {
				createLegacyAlias(legacy, primary);
				return { status: "alias-created", primary, legacy };
			} catch (error) {
				return { status: "alias-failed", primary, legacy, error: String(error) };
			}
		}
		if (legacyPointsAtPrimary(legacy, primary)) {
			return { status: "already-migrated", primary, legacy };
		}
		return {
			status: "conflict",
			primary,
			legacy,
			error: "both ~/.nakata and ~/.svelka exist as independent state trees",
		};
	}

	if (!legacyExists) {
		mkdirSync(primary, { recursive: true, mode: 0o700 });
		try {
			createLegacyAlias(legacy, primary);
			return { status: "created", primary, legacy };
		} catch (error) {
			return { status: "alias-failed", primary, legacy, error: String(error) };
		}
	}

	// Never rename a symlink/file or an unexpected object into the canonical root.
	if (!isDirectory(legacy) || lstatSync(legacy).isSymbolicLink()) {
		return { status: "conflict", primary, legacy, error: `${legacy} is not a real directory` };
	}

	renameSync(legacy, primary);
	try {
		createLegacyAlias(legacy, primary);
		return { status: "migrated", primary, legacy };
	} catch (error) {
		// Roll back the atomic rename if the compatibility alias cannot be created.
		try {
			renameSync(primary, legacy);
		} catch {
			// If rollback itself fails, report the original error; no destructive retry.
		}
		return { status: "alias-failed", primary, legacy, error: String(error) };
	}
}