// Shared system-prompt tail sections, appended by BOTH entrypoints (TUI +
// headless CLI) through this single helper. Skills, MCP instructions, lifecycle
// resume, and common completion/evidence guidance live here so the entrypoints
// cannot drift. Output style is owned by getSystemPrompt() itself; keeping it
// here as well duplicated the persona in every non-default run.
//
// smoke-output-style.ts guards both ownership seams: output style in system.ts,
// shared tail invocation in both entrypoints.

export interface SkillInfoLike {
	name: string;
	description: string;
	source?: string;
}

export interface McpInstructionLike {
	server: string;
	text: string;
}

/**
 * Append entrypoint-shared sections to an already-built system prompt:
 * discovered skills, MCP server instructions, and common completion/evidence
 * guidance. Output style is already part of the base prompt assembled by
 * getSystemPrompt().
 */
export async function appendSharedPromptSections(
	systemPrompt: string,
	skillInfos: readonly SkillInfoLike[],
	mcpInstructions: readonly McpInstructionLike[],
	/**
	 * Working directory of the run (retained for entrypoint call-signature
	 * compatibility; project-scoped persistent goal auto-injection is disabled
	 * while SetGoal remains unregistered).
	 */
	_cwd?: string,
): Promise<string> {
	// Surface discovered skills so the model knows what exists and can invoke
	// them via the Skill tool. Builtin/project skills keep descriptions because
	// they define Nakata/project behavior; the potentially huge user catalog keeps
	// semantic names only and loads full instructions lazily on selection.
	if (skillInfos.length > 0) {
		const detailed = skillInfos.filter(
			(s) => s.source !== undefined && s.source !== "user",
		);
		const compact = skillInfos.filter(
			(s) => s.source === undefined || s.source === "user",
		);
		const rows: string[] = [];
		for (let i = 0; i < compact.length; i += 8) {
			rows.push(
				`- ${compact
					.slice(i, i + 8)
					.map((s) => s.name)
					.join(", ")}`,
			);
		}
		const catalog = [
			...detailed.map((s) => `- ${s.name}: ${s.description}`),
			...(rows.length > 0 ? ["User skills (names only):", ...rows] : []),
		].join("\n");
		systemPrompt +=
			"\n\n# Available Skills\n\n" +
			"Skill names below are semantic handles. When one plausibly matches the task, " +
			"invoke the Skill tool yourself to load its full instructions, then follow them " +
			"(if Skill is deferred in tiered mode, attach it via ToolSearch first). " +
			"Do not ask the user to invoke a skill or type a slash command. Capability selection " +
			"is your responsibility. Ask only when the task itself requires user authorization, " +
			"missing information, or a consequential choice.\n\n" +
			catalog;
	}

	// Surface any usage instructions the connected MCP servers returned.
	if (mcpInstructions.length > 0) {
		systemPrompt +=
			"\n\n# MCP Server Instructions\n\n" +
			mcpInstructions.map((m) => `## ${m.server}\n\n${m.text}`).join("\n\n");
	}

	// Turn-completion, evidence, tool-economy, and entity-freshness contract:
	// applies to BOTH entrypoints (including --lean runs where Operating directives
	// are omitted).
	systemPrompt +=
		"\n\n# Turn completion\n" +
		"After the last tool call in a turn, state the answer clearly without repeating pre-tool status prose; a bare \"Done.\" is not a reply.\n\n" +
		"# Honest evidence\n" +
		"Every claim of completion, correctness, or bug fix must cite observable external evidence (command run, pass count, exit code, or diff). Never claim \"tests passed\", \"verified\", or \"fixed\" without proof; if unverified, explicitly state \"unverified\".\n\n" +
		"# Tool economy\n" +
		"Use as many tool calls as needed and no more. Settle simple one-call factual checks in one call; do not repeat identical calls without new evidence.\n\n" +
		"# Unknown entities\n" +
		"Search before answering whenever a prompt names an unfamiliar product, model, version, or proper noun, or asks about current status/comparisons of fast-moving releases—even when a name looks familiar.";

	return systemPrompt;
}
