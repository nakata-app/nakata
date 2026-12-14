// Sticky model selection. Mirrors the theme persist contract (~/.svelka/theme):
// the last model chosen via /model survives a restart, so the TUI reopens on the
// model the user last picked instead of dropping back to the provider default.
// Precedence at startup stays env-first: SVELKA_MODEL pins per-invocation and
// wins over this file; this file only fills the gap the default used to fill.

import { existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { atomicWriteFile } from "../../utils/atomic-write.ts";
import { resolveNakataStateDir } from "../../utils/nakata-state-dir.ts";

function modelPath(home: string): string {
	return join(resolveNakataStateDir(home), "model");
}

function isSymlink(path: string): boolean {
	try {
		return lstatSync(path).isSymbolicLink();
	} catch {
		return false;
	}
}

function trustedModelDir(path: string, create: boolean): boolean {
	const dir = dirname(path);
	try {
		if (!existsSync(dir)) {
			if (!create) return false;
			mkdirSync(dir, { recursive: true, mode: 0o700 });
		}
		const stat = lstatSync(dir);
		return stat.isDirectory() && !stat.isSymbolicLink();
	} catch {
		return false;
	}
}

// The persisted model id, or undefined when nothing was ever saved (or the file
// is unreadable/untrusted). Never follow a symlinked state directory or leaf:
// bootstrap treats this value as an explicit model and may warm it remotely.
export function loadModelName(home: string = homedir()): string | undefined {
	const path = modelPath(home);
	if (!trustedModelDir(path, false) || isSymlink(path) || !existsSync(path)) return undefined;
	try {
		const raw = readFileSync(path, "utf8").trim();
		return raw.length > 0 ? raw : undefined;
	} catch {
		return undefined;
	}
}

// Best-effort save. A read-only HOME or full disk must not crash the switch, so
// failures are swallowed and reported via the boolean. Refuse a symlinked state
// directory; write via a private temp sibling then rename over the leaf so a
// pre-existing leaf symlink is replaced instead of following it to its target.
export function saveModelName(id: string, home: string = homedir()): boolean {
	const name = id.trim();
	if (name.length === 0) return false;
	const path = modelPath(home);
	try {
		if (!trustedModelDir(path, true)) return false;
		atomicWriteFile(path, name, { replaceSymlink: true });
		return true;
	} catch {
		return false;
	}
}
