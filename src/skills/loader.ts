// Skill discovery + frontmatter parsing. No external YAML dependency: the parser
// reads only flat `key: value` pairs, which is all skill frontmatter
// uses (name + description). Bodies are read lazily on invocation, not here.

import { closeSync, type Dirent, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { SkillMeta, SkillSource } from "./types.ts";
import { runtimeHome } from "../profile/runtime.ts";
import { nakataEnv } from "../compat/nakata-env.ts";
import { legacySvelkaStateHome, nakataStateHome } from "../compat/nakata-storage.ts";
import { checkedSkill } from "./defense.ts";
import { embeddedBuiltinSkills } from "./builtin.ts";

// This module's own directory locates builtin source files for development.
// Production binaries use embeddedBuiltinSkills so no adjacent files are needed.
const HERE = fileURLToPath(new URL(".", import.meta.url));

const FRONTMATTER_HEAD_BYTES = 4096;
const frontmatterHeadBuf = Buffer.allocUnsafe(FRONTMATTER_HEAD_BYTES);
const OPEN_FENCE_RE = /^---[ \t]*\r?\n/;
const CLOSE_FENCE_RE = /\r?\n---[ \t]*(?:\r?\n|$)/;

function parseFrontmatterBlock(fm: string): Record<string, string> {
	const fields: Record<string, string> = {};
	for (const line of fm.split(/\r?\n/)) {
		const t = line.trim();
		if (!t || t.startsWith("#")) continue;
		const idx = t.indexOf(":");
		if (idx === -1) continue;
		const key = t.slice(0, idx).trim();
		let val = t.slice(idx + 1).trim();
		// Strip one layer of matching surrounding quotes.
		if (
			val.length >= 2 &&
			((val.startsWith('"') && val.endsWith('"')) ||
				(val.startsWith("'") && val.endsWith("'")))
		) {
			val = val.slice(1, -1);
		}
		if (key) fields[key] = val;
	}
	return fields;
}

/**
 * Parse a leading frontmatter block:
 *   ---
 *   name: foo
 *   description: bar
 *   ---
 *   <body>
 * Returns the flat field map and the remaining body. A file with no leading
 * `---` fence yields empty fields and the whole text as the body.
 */
export function parseFrontmatter(text: string): {
	fields: Record<string, string>;
	body: string;
} {
	const open = OPEN_FENCE_RE.exec(text);
	if (!open) return { fields: {}, body: text };
	const afterOpen = text.slice(open[0].length);
	const close = CLOSE_FENCE_RE.exec(afterOpen);
	if (!close) return { fields: {}, body: text };
	const fm = afterOpen.slice(0, close.index);
	const body = afterOpen.slice(close.index + close[0].length);
	return { fields: parseFrontmatterBlock(fm), body };
}

/**
 * Read only the leading frontmatter bytes of a SKILL.md so discovery never
 * loads or regex-scans multi-kilobyte markdown bodies. Falls back to a full
 * read if a file starts with a frontmatter fence whose closing `---` lies past
 * FRONTMATTER_HEAD_BYTES.
 */
function readFrontmatterFields(file: string): Record<string, string> | undefined {
	let fd: number;
	try {
		fd = openSync(file, "r");
	} catch {
		return undefined;
	}
	let bytesRead = 0;
	try {
		bytesRead = readSync(fd, frontmatterHeadBuf, 0, FRONTMATTER_HEAD_BYTES, 0);
	} catch {
		return undefined;
	} finally {
		try {
			closeSync(fd);
		} catch {
			/* best-effort */
		}
	}
	if (bytesRead === 0) return {};
	const head = frontmatterHeadBuf.subarray(0, bytesRead).toString("utf8");
	const open = OPEN_FENCE_RE.exec(head);
	if (!open) return {};
	const afterOpen = head.slice(open[0].length);
	const close = CLOSE_FENCE_RE.exec(afterOpen);
	if (close) return parseFrontmatterBlock(afterOpen.slice(0, close.index));
	if (bytesRead < FRONTMATTER_HEAD_BYTES) return {};
	try {
		return parseFrontmatter(readFileSync(file, "utf8")).fields;
	} catch {
		return undefined;
	}
}

/** Scan one skills root for `<dir>/SKILL.md` entries. Missing root → []. */
function scanRoot(root: string, source: SkillSource): SkillMeta[] {
	let entries: Dirent[];
	try {
		// Sorted so a same-name collision within one root resolves deterministically.
		entries = readdirSync(root, { withFileTypes: true }).sort((a, b) =>
			a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
		);
	} catch {
		return [];
	}
	const out: SkillMeta[] = [];
	for (const entry of entries) {
		const dir = join(root, entry.name);
		if (!entry.isDirectory()) {
			if (!entry.isSymbolicLink()) continue;
			try {
				if (!statSync(dir).isDirectory()) continue;
			} catch {
				continue;
			}
		}
		const file = join(dir, "SKILL.md");
		let fields;
		try {
			fields = source === "builtin" ? readFrontmatterFields(file) : parseFrontmatter(checkedSkill(file, true)).fields;
		} catch { continue; }
		if (!fields) continue;
		// name falls back to the directory name; a malformed/description-less skill
		// still surfaces (a silent drop would confuse the user more than a stub line).
		const name = (fields.name || entry.name).trim();
		const description = (fields.description || "(no description)").trim();
		if (!name) continue;
		out.push({ name, description, path: file, source });
	}
	return out;
}

function samePhysicalDir(a: string, b: string): boolean {
	try {
		return realpathSync(a) === realpathSync(b);
	} catch {
		return resolve(a) === resolve(b);
	}
}

/** The three skill roots, lowest precedence first. */
export function skillRoots(
	cwd: string,
): { root: string; source: SkillSource }[] {
	const home = runtimeHome();
	const roots: { root: string; source: SkillSource }[] = [
		{ root: join(HERE, "builtin"), source: "builtin" },
		{ root: join(legacySvelkaStateHome(home), "skills"), source: "user" },
		{ root: join(nakataStateHome(home), "skills"), source: "user" },
	];
	// When launched from the user's home (or runtime home), ~/.nakata/skills is
	// the user catalog, not a project-local skill directory.
	const isHomeCwd =
		samePhysicalDir(cwd, home) || samePhysicalDir(cwd, homedir());
	if (!nakataEnv("PROFILE") && !isHomeCwd) {
		roots.push(
			{ root: join(cwd, ".svelka", "skills"), source: "project" },
			{ root: join(cwd, ".nakata", "skills"), source: "project" },
		);
	}
	return roots;
}

/**
 * Load all skill metadata, applying precedence: project > user > builtin. On a
 * name collision the higher-precedence (later) source wins, the same
 * more-specific-scope-overrides rule the settings cascade uses.
 */
export function loadSkills(cwd: string): SkillMeta[] {
	const byName = new Map<string, SkillMeta>();
	for (const builtin of embeddedBuiltinSkills) {
		const { fields, body } = parseFrontmatter(builtin.text);
		const name = (fields.name || builtin.directory).trim();
		if (!name) continue;
		byName.set(name, {
			name,
			description: (fields.description || "(no description)").trim(),
			path: `builtin:${builtin.directory}/SKILL.md`,
			source: "builtin",
			embeddedBody: body,
		});
	}
	// Deduplicate roots that resolve to the same physical directory (e.g.
	// ~/.svelka -> ~/.nakata symlink). Keep the LAST entry within the same
	// source so canonical .nakata paths win over legacy .svelka, but never
	// promote a user root to "project" if a project path symlinks to it.
	const candidates = skillRoots(cwd).filter((r) => r.source !== "builtin");
	const userReals = new Set<string>();
	const lastIndexByReal = new Map<string, number>();
	const resolved: Array<{ root: string; source: SkillSource; real: string } | null> =
		candidates.map((c, idx) => {
			try {
				const real = realpathSync(c.root);
				if (c.source === "user") {
					userReals.add(real);
					lastIndexByReal.set(real, idx);
					return { ...c, real };
				}
				if (userReals.has(real)) {
					return null;
				}
				lastIndexByReal.set(real, idx);
				return { ...c, real };
			} catch {
				return null;
			}
		});
	for (let i = 0; i < resolved.length; i++) {
		const item = resolved[i];
		if (!item || lastIndexByReal.get(item.real) !== i) continue;
		for (const meta of scanRoot(item.root, item.source)) {
			byName.set(meta.name, meta);
		}
	}
	return [...byName.values()];
}
