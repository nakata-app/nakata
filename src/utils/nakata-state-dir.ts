import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * Return the canonical Nakata state directory for a workspace when the legacy
 * .svelka name is the exact sibling alias created by the Svelka -> Nakata rename.
 * Any other symlink is left untouched so the caller's normal symlink guard can
 * reject it.
 */
export function resolveNakataStateDir(cwd: string): string {
	const legacy = join(cwd, ".svelka");
	const canonical = join(cwd, ".nakata");
	try {
		if (
			existsSync(legacy) &&
			lstatSync(legacy).isSymbolicLink() &&
			existsSync(canonical) &&
			!lstatSync(canonical).isSymbolicLink() &&
			resolve(dirname(legacy), readlinkSync(legacy)) === canonical &&
			realpathSync(legacy) === realpathSync(canonical)
		) {
			return canonical;
		}
	} catch {
		// Fail closed: returning the legacy path lets the caller reject the link.
	}
	return legacy;
}
