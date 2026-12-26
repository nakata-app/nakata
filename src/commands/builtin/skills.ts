import { checkedSkill, pinnedSkill, unsafeSkillText } from "../../skills/defense.ts";
import type { LocalCommand } from "../types.ts";
import { loadSkills } from "../../skills/loader.ts";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { runtimeHome } from "../../profile/runtime.ts";
import { nakataStateHome } from "../../compat/nakata-storage.ts";

/** Sanitize a skill name: only alnum, dash, underscore. Prevents path traversal. */
function sanitizeSkillName(name: string): string | null {
	return /^[a-zA-Z0-9_-]+$/.test(name) ? name : null;
}

/** Resolve the target SKILL.md for a user or project skill, or null on bad scope. */
function skillTarget(
	scope: string,
	cwd: string,
	name: string,
): { file: string; dir: string } | null {
	const home = runtimeHome();
	const root =
		scope === "user" ? join(nakataStateHome(home), "skills") : join(cwd, ".nakata", "skills");
	const dir = join(root, name);
	return { file: join(dir, "SKILL.md"), dir };
}

/** Load a skill's current body text (frontmatter stripped). */
function skillBody(meta: {
	path: string;
	embeddedBody?: string;
	name: string;
	description: string;
}): string {
	if (meta.embeddedBody !== undefined) return meta.embeddedBody || "";
	try {
		const text = checkedSkill(meta.path);
		const m = /^---[ 	]*\r?\n[\s\S]*?\r?\n---[ 	]*\r?\n?([\s\S]*)$/.exec(text);
		return m ? m[1] : text;
	} catch {
		return "";
	}
}

/** Rewrite a user/project skill file with given frontmatter fields + body. Returns error or null. */
function writeSkillFile(file: string, name: string, description: string, body: string): string | null {
	if (unsafeSkillText(description + "\n" + body) || pinnedSkill(dirname(file))) return "Skill blocked by integrity policy";
	try {
		mkdirSync(file.slice(0, file.lastIndexOf("/")), { recursive: true });
		writeFileSync(
			file,
			`---\nname: ${name}\ndescription: ${description}\n---\n${body}`,
			"utf8",
		);
		return null;
	} catch (e) {
		return e instanceof Error ? e.message : String(e);
	}
}

/** Parse --scope out of args, returning { scope, rest }. */
function parseScope(args: string[]): { scope: string; rest: string[] } {
	const scopeArg = args.indexOf("--scope");
	if (scopeArg !== -1) {
		const val = args[scopeArg + 1];
		if (val === "user" || val === "project") {
			return {
				scope: val,
				rest: args.slice(0, scopeArg).concat(args.slice(scopeArg + 2)),
			};
		}
	}
	if (args.includes("--project")) {
		return { scope: "project", rest: args.filter((a) => a !== "--project") };
	}
	return { scope: "user", rest: args };
}

export const skillsCommand: LocalCommand = {
	type: "local",
	name: "skills",
	description:
		"Browse, fork, create, write, or append skills. Usage: /skills list | fork <name> | create <name> [--desc ...] | write <name> <body...> | append <name> <text...> [--scope user|project]",
	async execute(input, ctx) {
		const args = input.args.map((a) => a.trim()).filter(Boolean);
		const sub = (args[0] ?? "list").toLowerCase();

		// Interactive picker in TUI mode (no args or just "list" in TUI).
		if (sub === "list" || sub === "ls" || args.length === 0) {
			const skills = loadSkills(ctx.cwd);
			if (skills.length === 0) {
				return { content: "No skills found." };
			}
			const lines = [
				`Skills (${skills.length})`,
				"",
				...skills.map(
					(s) =>
						`  ${s.name.padEnd(24)} [${s.source}] ${s.description.slice(0, 60)}`,
				),
				"",
				"  /skills fork <name> [--scope user|project]  copy a skill to your own scope",
			];
			return { content: lines.join("\n") };
		}

		if (sub === "fork" || sub === "copy") {
			const name = args[1];
			if (!name) {
				return {
					content: "Usage: /skills fork <name> [--scope user|project]",
					isError: true,
				};
			}
			let scope = "user";
			if (args.includes("--scope")) {
				scope = args[args.indexOf("--scope") + 1] ?? "user";
			} else if (args.includes("--project")) {
				scope = "project";
			}
			if (scope !== "user" && scope !== "project") {
				return { content: `Scope must be "user" or "project".`, isError: true };
			}

			// Sanitize skill name: only alnum, dash, underscore. Prevents path traversal.
			if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
				return {
					content: `Invalid skill name "${name}". Use only letters, digits, dash, underscore.`,
					isError: true,
				};
			}

			const skills = loadSkills(ctx.cwd);
			const skill = skills.find((s) => s.name === name);
			if (!skill) {
				return { content: `No skill named "${name}".`, isError: true };
			}

			// Read the original SKILL.md content.
			let content: string;
			if (skill.embeddedBody !== undefined) {
				// Builtin: reconstruct from frontmatter + body.
				const body = skill.embeddedBody || "";
				content = `---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n${body}`;
			} else {
				try {
					content = checkedSkill(skill.path);
				} catch {
					return {
						content: `Failed to read skill source: ${skill.path}`,
						isError: true,
					};
				}
			}

			// Determine target directory.
			const home = runtimeHome();
			const targetRoot =
				scope === "user"
					? join(nakataStateHome(home), "skills")
					: join(ctx.cwd, ".nakata", "skills");
			const targetDir = join(targetRoot, name);
			const targetFile = join(targetDir, "SKILL.md");

			if (existsSync(targetFile)) {
				return {
					content: `Skill "${name}" already exists in ${scope} scope:\n  ${targetFile}\n  Delete it first if you want to re-fork.`,
					isError: true,
				};
			}

			try {
				mkdirSync(targetDir, { recursive: true });
			} catch {
				return {
					content: `Failed to create skill directory: ${targetDir}`,
					isError: true,
				};
			}
			try {
				if (unsafeSkillText(content) || pinnedSkill(targetDir)) throw new Error("Skill blocked by integrity policy");
				writeFileSync(targetFile, content, { encoding: "utf8", flag: "wx" });
			} catch {
				return {
					content: `Failed to write skill file: ${targetFile}`,
					isError: true,
				};
			}
			return {
				content: `✓ Forked "${name}" → ${scope} scope\n  ${targetFile}\n  You can now edit it locally; it overrides the builtin on name collision.`,
			};
		}

		// ---- create: make a new skill from scratch ----
		if (sub === "create" || sub === "new" || sub === "add") {
			const { scope, rest } = parseScope(args.slice(1));
			const name = rest[0];
			if (!name) {
				return {
					content:
						"Usage: /skills create <name> [--desc <description>] [--scope user|project]",
					isError: true,
				};
			}
			const clean = sanitizeSkillName(name);
			if (!clean) {
				return {
					content:
						`Invalid skill name "${name}". Use only letters, digits, dash, underscore.`,
					isError: true,
				};
			}
			// --desc captures the description (may contain spaces, quoted)
			const descIdx = rest.indexOf("--desc");
			let description = "";
			if (descIdx !== -1) {
				description = rest.slice(descIdx + 1).join(" ").trim();
			}
			if (!description) description = `${clean} skill (created via /skills create)`;

			const target = skillTarget(scope, ctx.cwd, clean);
			if (!target) {
				return { content: `Invalid scope "${scope}".`, isError: true };
			}
			if (existsSync(target.file)) {
				return {
					content: `Skill "${clean}" already exists in ${scope} scope:\n  ${target.file}\n  Use /skills write or /skills append to edit it.`,
					isError: true,
				};
			}
			const err = writeSkillFile(target.file, clean, description, "");
			if (err) {
				return { content: `Failed to create skill: ${err}`, isError: true };
			}
			return {
				content:
					`✓ Created skill "${clean}" in ${scope} scope\n  ${target.file}\n  Add instructions with /skills write ${clean} <body...>`,
			};
		}

		// ---- write: replace a skill's body ----
		if (sub === "write" || sub === "set") {
			const { scope, rest } = parseScope(args.slice(1));
			const name = rest[0];
			if (!name || rest.length < 2) {
				return {
					content:
						"Usage: /skills write <name> <body...> [--scope user|project]",
					isError: true,
				};
			}
			const clean = sanitizeSkillName(name);
			if (!clean) {
				return {
					content:
						`Invalid skill name "${name}". Use only letters, digits, dash, underscore.`,
					isError: true,
				};
			}
			const body = rest.slice(1).join(" ").trim();
			if (!body) {
				return { content: "Skill body is empty.", isError: true };
			}
			// Find an existing skill to preserve its description; else default.
			const skills = loadSkills(ctx.cwd);
			const existing = skills.find((s) => s.name === clean);
			const description =
				existing?.description && existing.description !== "(no description)"
					? existing.description
					: `${clean} skill`;

			const target = skillTarget(scope, ctx.cwd, clean);
			if (!target) {
				return { content: `Invalid scope "${scope}".`, isError: true };
			}
			const err = writeSkillFile(target.file, clean, description, `${body}\n`);
			if (err) {
				return { content: `Failed to write skill: ${err}`, isError: true };
			}
			return {
				content:
					`✓ Wrote "${clean}" body (${body.length} chars) → ${scope} scope\n  ${target.file}\n  It overrides the builtin on name collision.`,
			};
		};

	// ---- edit: targeted patch (fuzzy find-and-replace) ----
	// Replaces an exact old substring in the skill body with new text.
	// Usage: /skills edit <name> <old> <new> [--scope user|project]
	if (sub === "edit" || sub === "patch") {
		const { scope, rest } = parseScope(args.slice(1));
		const name = rest[0];
		if (!name || rest.length < 3) {
			return {
				content:
					"Usage: /skills edit <name> <old> <new> [--scope user|project]  (replaces exact old text in the skill body)",
				isError: true,
			};
		}
		const clean = sanitizeSkillName(name);
		if (!clean) {
			return {
				content:
					`Invalid skill name "${name}". Use only letters, digits, dash, underscore.`,
				isError: true,
			};
		}
		const oldText = rest[1];
		const newText = rest.slice(2).join(" ").trim();
		if (!oldText || !newText) {
			return { content: "Both <old> and <new> are required.", isError: true };
		}

		const target = skillTarget(scope, ctx.cwd, clean);
		if (!target) {
			return { content: `Invalid scope "${scope}".`, isError: true };
		}
		const isUserFile = existsSync(target.file);
		if (!isUserFile) {
			return {
				content: `Skill "${clean}" has no user file to patch (${target.file}). Use /skills write to create one first.`,
				isError: true,
			};
		}
		const base = readFileSync(target.file, "utf8");
		const fm = /^---[ 	]*\r?\n([\s\S]*?)\r?\n---[ 	]*\r?\n?/.exec(base);
		const descMatch = fm ? /^description:\s*(.+)$/m.exec(fm[1]) : null;
		const description = descMatch ? descMatch[1].trim() : `${clean} skill`;
		const m = /^---[ 	]*\r?\n[\s\S]*?\r?\n---[ 	]*\r?\n?([\s\S]*)$/.exec(base);
		const body = m ? m[1] : base;
		const idx = body.indexOf(oldText);
		if (idx === -1) {
			return {
				content: `Old text not found in "${clean}" body. Nothing changed.`,
				isError: true,
			};
		}
		const patched = body.slice(0, idx) + newText + body.slice(idx + oldText.length);
		const err = writeSkillFile(target.file, clean, description, patched);
		if (err) {
			return { content: `Failed to patch skill: ${err}`, isError: true };
		}
		return {
			content:
				`✓ Patched "${clean}" (replaced ${oldText.length} chars with ${newText.length}) → ${scope} scope\n  ${target.file}`,
		};
	}

	// ---- append: extend a skill's body ----
		if (sub === "append" || sub === "add-to" || sub === "extend") {
			const { scope, rest } = parseScope(args.slice(1));
			const name = rest[0];
			if (!name || rest.length < 2) {
				return {
					content:
						"Usage: /skills append <name> <text...> [--scope user|project]",
					isError: true,
				};
			}
			const clean = sanitizeSkillName(name);
			if (!clean) {
				return {
					content:
						`Invalid skill name "${name}". Use only letters, digits, dash, underscore.`,
					isError: true,
				};
			}
			const addition = rest.slice(1).join(" ").trim();
			if (!addition) {
				return { content: "Nothing to append.", isError: true };
			}

			const skills = loadSkills(ctx.cwd);
			const existing = skills.find((s) => s.name === clean);
			const description =
				existing?.description && existing.description !== "(no description)"
					? existing.description
					: `${clean} skill`;

			const target = skillTarget(scope, ctx.cwd, clean);
			if (!target) {
				return { content: `Invalid scope "${scope}".`, isError: true };
			}
			const isUserFile = existsSync(target.file);
			let userText = "";
			if (isUserFile) {
				try {
					userText = readFileSync(target.file, "utf8");
				} catch (error) {
					return {
						content: `Failed to read skill "${clean}": ${
							error instanceof Error ? error.message : String(error)
						}`,
						isError: true,
					};
				}
			}
			const base = isUserFile
				? userText
				: existing && existing.embeddedBody !== undefined
					? `---\nname: ${clean}\ndescription: ${description}\n---\n${skillBody(existing)}`
					: `---\nname: ${clean}\ndescription: ${description}\n---\n`;
			const m = /^---[ 	]*\r?\n[\s\S]*?\r?\n---[ 	]*\r?\n?([\s\S]*)$/.exec(base);
			const body = m ? m[1] : base;
			const err = writeSkillFile(target.file, clean, description, `${body}${addition}\n`);
			if (err) {
				return { content: `Failed to append: ${err}`, isError: true };
			}
			return {
				content:
					`✓ Appended to "${clean}" (+${addition.length} chars) → ${scope} scope\n  ${target.file}`,
			};
		}

		return {
			content: "Usage: /skills list | fork <name> | create <name> [--desc ...] | write <name> <body...> | edit <name> <old> <new> | append <name> <text...>",
			isError: true,
		};
	},
};
