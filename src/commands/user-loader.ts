// User-defined slash commands. Turns a markdown file in
// commands/<name>.md into a "/name" prompt command: the body is the prompt
// template, with $ARGUMENTS (all args, space-joined) and $1..$9 (positional)
// substituted from what the user typed after the command. Svelka mirrors this
// under .svelka/commands, user (~/.svelka/commands) and project
// (<cwd>/.svelka/commands), the project winning on a name collision.
//
// A name that collides with a built-in command is NOT loaded over it: built-ins
// win (registerUserCommands skips the collision), so a stray file can't shadow
// /help, /clear, etc. Discovery + frontmatter parsing reuse the skills loader's
// dependency-free parser. Every filesystem step is fail-safe: an unreadable file
// or missing root is skipped, never fatal.

import { type Dirent, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { legacySvelkaStateHome, nakataStateHome } from "../compat/nakata-storage.ts";
import { join } from "node:path";
import { parseFrontmatter } from "../skills/loader.ts";
import type { CommandRegistry } from "./registry.ts";
import type { PromptCommand } from "./types.ts";

interface RawCmd {
	name: string;
	description: string;
	argumentHint: string;
	body: string;
}

/**
 * Substitute $ARGUMENTS (all args) and $1..$9 (positional) into a template. A
 * single pass with a function replacement, deliberately: a STRING replacement
 * would let "$" inside an arg (e.g. "$&", "$1") be reinterpreted as a special
 * replacement pattern, and two separate passes would re-substitute a "$1" that
 * an arg expanded into. The function form inserts every value literally.
 */
function substitute(body: string, args: string[]): string {
	return body.replace(/\$ARGUMENTS\b|\$([1-9])\b/g, (_m, d?: string) =>
		d ? (args[Number(d) - 1] ?? "") : args.join(" "),
	);
}

/** Scan one commands root for top-level `*.md` files. Missing root → []. */
function scanRoot(root: string): RawCmd[] {
	let entries: Dirent[];
	try {
		// Sorted for deterministic resolution of a same-name collision in one root.
		entries = readdirSync(root, { withFileTypes: true }).sort((a, b) =>
			a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
		);
	} catch {
		return [];
	}
	const out: RawCmd[] = [];
	for (const entry of entries) {
		// Case-insensitive so "Cmd.MD" works on case-sensitive filesystems too.
		if (!entry.name.toLowerCase().endsWith(".md")) continue;
		const file = join(root, entry.name);
		if (!entry.isFile()) {
			if (!entry.isSymbolicLink()) continue;
			try {
				if (!statSync(file).isFile()) continue;
			} catch {
				continue;
			}
		}
		let text: string;
		try {
			text = readFileSync(file, "utf8");
		} catch {
			continue;
		}
		const { fields, body } = parseFrontmatter(text);
		const trimmed = body.trim();
		// A frontmatter-only file expands to nothing useful, skip it rather than
		// register a command that sends an empty prompt.
		if (!trimmed) continue;
		const name = entry.name.slice(0, -3); // strip ".md"
		if (!name) continue;
		// Skip names the slash parser can't dispatch (must start with a letter; see
		// commands/parser.ts COMMAND_RE), they would register an un-reachable phantom
		// command that silently falls through to the model as a raw prompt.
		if (!/^[A-Za-z][\w-]*$/.test(name)) continue;
		out.push({
			name,
			description: (fields.description || `User command (${entry.name})`).trim(),
			argumentHint: (fields["argument-hint"] || "").trim(),
			body: trimmed,
		});
	}
	return out;
}

/**
 * Load user-defined prompt commands, applying precedence: project > user. The
 * returned commands are NOT yet checked against built-ins, registerUserCommands
 * does that.
 */
export function loadUserCommands(cwd: string): PromptCommand[] {
	const byName = new Map<string, RawCmd>();
	const roots = [
		join(legacySvelkaStateHome(homedir()), "commands"),
		join(nakataStateHome(homedir()), "commands"),
		join(cwd, ".svelka", "commands"),
		join(cwd, ".nakata", "commands"),
	];
	// Deduplicate symlink/same-dir roots keeping the last (highest-precedence) entry.
	const lastIndexByReal = new Map<string, number>();
	const resolved: Array<{ root: string; real: string } | null> = roots.map((root, idx) => {
		try {
			const real = realpathSync(root);
			lastIndexByReal.set(real, idx);
			return { root, real };
		} catch {
			return null;
		}
	});
	for (let i = 0; i < resolved.length; i++) {
		const item = resolved[i];
		if (!item || lastIndexByReal.get(item.real) !== i) continue;
		for (const c of scanRoot(item.root)) byName.set(c.name, c);
	}
	return [...byName.values()].map((c) => ({
		type: "prompt" as const,
		name: c.name,
		description: c.argumentHint
			? `${c.description} (args: ${c.argumentHint})`
			: c.description,
		async execute(input) {
			return { prompt: substitute(c.body, input.args) };
		},
	}));
}

/**
 * Register every user command into `registry`, skipping any whose name is
 * already taken by a built-in (built-ins win). Returns what was added and what
 * was skipped, so the caller can narrate it. Used by both entrypoints and the
 * smoke test (single source of truth for the built-in-wins rule).
 */
export function registerUserCommands(
	registry: CommandRegistry,
	cwd: string,
): { added: string[]; skipped: string[] } {
	const added: string[] = [];
	const skipped: string[] = [];
	for (const cmd of loadUserCommands(cwd)) {
		if (registry.has(cmd.name)) {
			skipped.push(cmd.name);
			continue;
		}
		registry.register(cmd, "user");
		added.push(cmd.name);
	}
	return { added, skipped };
}
