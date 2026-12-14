// Build the skill registry by discovering skills under all roots for `cwd`
// (built-in + ~/.svelka/skills + <cwd>/.svelka/skills), with precedence applied.

import { SkillRegistry } from "./registry.ts";
import { loadSkills } from "./loader.ts";
import type { SkillMeta } from "./types.ts";

export function buildSkillRegistry(
	cwd: string,
	preloaded?: readonly SkillMeta[],
): SkillRegistry {
	const registry = new SkillRegistry();
	for (const meta of preloaded ?? loadSkills(cwd)) registry.register(meta);
	return registry;
}

export { SkillRegistry } from "./registry.ts";
export { loadSkills, parseFrontmatter, skillRoots } from "./loader.ts";
export type { Skill, SkillMeta, SkillSource } from "./types.ts";
