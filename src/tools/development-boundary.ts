import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

const READ_TOOLS = new Set(["Read", "Grep", "Glob", "LS"]);
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit"]);
const FROZEN_NAMES = new Set(["AGENTS.md", "CLAUDE.md", "SELF_IMPROVING.md"]);

export function isDevelopmentChild(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.SVELKA_DEVELOPMENT_CHILD === "1";
}

export function developmentToolAllowed(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
	if (READ_TOOLS.has(name)) return true;
	if (env.SVELKA_DEVELOPMENT_ROLE !== "worker") return false;
	if (EDIT_TOOLS.has(name)) return true;
	// Evolution evaluation runs the worker inside a sealed container (networkless
	// Docker, read-only candidate, writable /task only). Its coding tasks need a
	// shell to unpack fixtures and run the focused test; without it every real
	// repository task fails before it starts (live 2026-10-09: 0/6 regardless of
	// model). Outside that sandbox the worker role stays file-only.
	return name === "Bash" && env.SVELKA_EVOLUTION_EVALUATION === "1";
}

/** Resolve existing ancestors too: a newly created nested file must not escape
 * through a symlink, and a dangling symlink fails closed. */
function realDestination(path: string): string {
	try { return realpathSync(path); } catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		try {
			if (lstatSync(path).isSymbolicLink()) throw new Error("Unresolved symlink");
		} catch (statError) {
			if ((statError as NodeJS.ErrnoException).code !== "ENOENT") throw statError;
		}
		const parent = dirname(path);
		if (parent === path) throw error;
		return join(realDestination(parent), basename(path));
	}
}

/** Captured at executor creation, independent of permission mode or allow rules. */
export function createDevelopmentBoundary(cwd: string, env: NodeJS.ProcessEnv = process.env): (name: string, input: Record<string, unknown>) => string | undefined {
	if (!isDevelopmentChild(env)) return () => undefined;
	const settings = { ...env };
	let root: string;
	try {
		const configured = settings.SVELKA_DEVELOPMENT_ROOT;
		if (!configured || !isAbsolute(configured) || !["worker", "reviewer"].includes(settings.SVELKA_DEVELOPMENT_ROLE ?? "")) throw new Error("Missing root or role");
		root = realpathSync(configured);
		if (root !== configured || realpathSync(cwd) !== root) throw new Error("Worktree root mismatch");
	} catch { return () => "Development boundary: invalid worktree root or role."; }
	const inside = (path: string) => {
		const rel = relative(root, path);
		return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
	};
	return (name, input) => {
		if (!developmentToolAllowed(name, settings)) return `Development boundary: ${name} is unavailable for this role.`;
		const fileTool = name === "Read" || EDIT_TOOLS.has(name);
		const raw = fileTool ? input.file_path : (input.path ?? cwd);
		if (typeof raw !== "string" || !raw.trim() || /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return "Development boundary: a local filesystem path is required.";
		if (name === "Glob" && typeof input.pattern === "string" && (isAbsolute(input.pattern) || input.pattern.split(/[\\/]/).includes(".."))) return "Development boundary: use a relative glob without parent traversal.";
		const expanded = raw.trim() === "~" ? homedir() : raw.trim().startsWith("~/") ? join(homedir(), raw.trim().slice(2)) : raw.trim();
		const literal = resolve(cwd, expanded);
		try {
			const actual = realDestination(literal);
			if (!inside(literal) || !inside(actual)) return "Development boundary: path is outside this worktree.";
			if (EDIT_TOOLS.has(name) && [literal, actual].some(path => relative(root, path).split(sep).some(part => part === ".git" || part === "node_modules" || FROZEN_NAMES.has(part)))) return "Development boundary: repository metadata, dependencies and instruction files are frozen.";
			if (name === "Read" && [literal, actual].some(path => [".png", ".jpg", ".jpeg", ".gif", ".webp", ".pdf"].includes(extname(path).toLowerCase()))) return "Development boundary: media reads that invoke a vision provider are unavailable.";
		} catch { return "Development boundary: path cannot be resolved safely."; }
		return undefined;
	};
}
