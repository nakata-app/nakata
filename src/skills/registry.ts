// Skill registry, holds skill METADATA (name + description + path). The full
// instruction body is read from disk lazily by load(), so startup stays cheap no
// matter how many skills exist. Precedence is already resolved by loadSkills()
// before registration, so register() OVERRIDES on name collision (it does not
// throw, unlike the tool/command registries where a duplicate is a wiring bug).

import { readFileSync } from "node:fs";
import { parseFrontmatter } from "./loader.ts";
import type { Skill, SkillMeta } from "./types.ts";

export class SkillRegistry {
	private readonly skills = new Map<string, SkillMeta>();

	register(meta: SkillMeta): void {
		this.skills.set(meta.name, meta);
	}

	get(name: string): SkillMeta | undefined {
		return this.skills.get(name);
	}

	has(name: string): boolean {
		return this.skills.has(name);
	}

	all(): SkillMeta[] {
		return [...this.skills.values()];
	}

	/** name + description for callers that must not receive path/source metadata. */
	infos(): { name: string; description: string }[] {
		return this.all().map((s) => ({
			name: s.name,
			description: s.description,
		}));
	}

	/** Read and return a skill's full instruction body. Undefined if unknown or if
	 *  the file was removed/unreadable since discovery (TOCTOU, never throws). */
	load(name: string): Skill | undefined {
		const meta = this.skills.get(name);
		if (!meta) return undefined;
		if (meta.embeddedBody !== undefined) {
			return { meta, body: meta.embeddedBody.trim() };
		}
		let text: string;
		try {
			text = readFileSync(meta.path, "utf8");
		} catch {
			return undefined;
		}
		const { body } = parseFrontmatter(text);
		return { meta, body: body.trim() };
	}
}
