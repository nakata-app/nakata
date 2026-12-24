// Bridges discovered skills into the slash-command registry so users can invoke
// them with "/skill-name [args]" directly from the prompt, not just via the
// model's Skill tool. Each SKILL.md becomes a PromptCommand: the skill body is
// injected as additionalContext and the user's args become the user message.
// Built-in commands win on name collisions (same rule as user-loader.ts).

import { checkedSkill } from "../skills/defense.ts";
import { loadSkills, parseFrontmatter } from "../skills/loader.ts";
import type { SkillMeta } from "../skills/types.ts";
import type { CommandRegistry } from "./registry.ts";
import type { PromptCommand } from "./types.ts";

function substitute(body: string, args: string[]): string {
	return body.replace(/\$ARGUMENTS\b|\$([1-9])\b/g, (_m, d?: string) =>
		d ? (args[Number(d) - 1] ?? "") : args.join(" "),
	);
}

export function loadSkillCommands(
	cwd: string,
	preloaded?: readonly SkillMeta[],
): PromptCommand[] {
	return (preloaded ?? loadSkills(cwd)).map((meta) => ({
		type: "prompt" as const,
		name: meta.name,
		description: meta.description,
		async execute(input) {
			let body: string;
			try {
				body = meta.embeddedBody?.trim() ?? parseFrontmatter(checkedSkill(meta.path)).body.trim();
			} catch {
				return { prompt: `Skill "${meta.name}" could not be loaded.` };
			}
			const substituted = substitute(body, input.args);
			const userArgs = input.args.join(" ").trim();
			return {
				prompt: userArgs || `Run the ${meta.name} skill.`,
				additionalContext: substituted,
			};
		},
	}));
}

export function registerSkillCommands(
	registry: CommandRegistry,
	cwd: string,
	preloaded?: readonly SkillMeta[],
): { added: string[]; skipped: string[] } {
	const added: string[] = [];
	const skipped: string[] = [];
	for (const cmd of loadSkillCommands(cwd, preloaded)) {
		if (registry.has(cmd.name)) {
			skipped.push(cmd.name);
			continue;
		}
		registry.register(cmd);
		added.push(cmd.name);
	}
	return { added, skipped };
}
