import { existsSync, readFileSync, statSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";

/**
 * Fast, spawn-free check for whether `cwd` resides inside a git working tree,
 * linked worktree, or bare repository, honoring `GIT_DIR` and `GIT_CEILING_DIRECTORIES`.
 */
export function isGitDirectorySync(cwd: string = process.cwd()): boolean {
	try {
		const envGitDir = process.env.GIT_DIR?.trim();
		if (envGitDir) {
			return existsSync(resolve(cwd, envGitDir));
		}
		let dir = resolve(cwd);
		if (!existsSync(dir)) return false;
		const ceilings = new Set(
			(process.env.GIT_CEILING_DIRECTORIES ?? "")
				.split(delimiter)
				.map((entry) => entry.trim())
				.filter(Boolean)
				.map((entry) => resolve(entry)),
		);
		while (true) {
			const dotGit = join(dir, ".git");
			if (existsSync(dotGit)) {
				try {
					const st = statSync(dotGit);
					if (st.isDirectory() && existsSync(join(dotGit, "HEAD"))) return true;
					if (st.isFile() && readFileSync(dotGit, "utf8").trimStart().startsWith("gitdir:")) {
						return true;
					}
				} catch {
					/* unreadable .git — keep walking */
				}
			}
			if (
				existsSync(join(dir, "HEAD")) &&
				existsSync(join(dir, "objects")) &&
				existsSync(join(dir, "refs"))
			) {
				return true;
			}
			const parent = dirname(dir);
			if (parent === dir || ceilings.has(parent)) break;
			dir = parent;
		}
		return false;
	} catch {
		return false;
	}
}
