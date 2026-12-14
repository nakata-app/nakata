// Svelka skill CONTRACT, a SKILL.md file with YAML
// frontmatter (name, description) plus a markdown body of instructions. The model
// invokes a skill via the Skill tool; the body is loaded and returned for the
// model to follow. Skills are NOT tools, they carry no code, only instructions;
// any action a skill describes still runs through the normal, permission-gated
// tools. Discovery + body loading happen at the CLI boundary, NEVER in the
// engine, the invariant is preserved.

export type SkillSource = "builtin" | "user" | "project";

/** Lightweight skill metadata, parsed from SKILL.md frontmatter at load time. */
export interface SkillMeta {
	/** Identifier the model calls (frontmatter `name`, else the directory name). */
	name: string;
	/** One-line purpose, shown to the model in the available-skills list. */
	description: string;
	/** Absolute SKILL.md path, or a builtin: URI for embedded skills. */
	path: string;
	/** Where the skill came from. Higher-precedence sources override lower ones. */
	source: SkillSource;
	/** Body embedded in the compiled binary for builtin skills. */
	embeddedBody?: string;
}

/** A fully-loaded skill: metadata + the markdown instruction body. */
export interface Skill {
	meta: SkillMeta;
	/** The SKILL.md body, everything after the frontmatter block. */
	body: string;
}
