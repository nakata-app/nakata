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
 * discovered skills, MCP server instructions, common runtime guidance, and
 * optional lifecycle resume context. Output style is already part of the base
 * prompt assembled by getSystemPrompt().
 */
export async function appendSharedPromptSections(
	systemPrompt: string,
	skillInfos: readonly SkillInfoLike[],
	mcpInstructions: readonly McpInstructionLike[],
	/**
	 * Working directory of the run. When provided AND an active lifecycle goal
	 * exists for it, the transcript-free resume context (goal, verified vs
	 * unverified criteria, open/blocking obligations with owner + provenance,
	 * evidence validity, next action) is injected here so a FRESH session picks
	 * up shared work automatically — without the old conversation and without the
	 * user having to run /status. Injected at the entrypoint (not the engine) to
	 * keep the engine pure, and via this single shared helper so the TUI and
	 * headless entrypoints cannot drift.
	 */
	cwd?: string,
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
			"invoke the Skill tool yourself to load its full instructions, then follow them. " +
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

	// Turn-completion and evidence discipline (tool-call reply / knowledge-cutoff
	// sections): applies to BOTH entrypoints.
	systemPrompt +=
		"\n\n# Turn completion\n" +
		"After its last tool call in a turn, state the answer the person asked for clearly. " +
		"A sign-off alone, such as \"Done.\", is not a reply. " +
		"For coding or mutation tasks, include the concrete verification evidence (command run, pass count, or output snippet). " +
		"Do not repeat in the reply what you already wrote before a tool call.\n\n" +
		"# Honest evidence\n" +
		"Every claim of completion, correctness, or bug fix must cite observable external evidence. " +
		"Never claim \"tests passed\", \"verified\", or \"fixed\" without showing the command outcome or diff. " +
		"If an action was not verified independently, explicitly state \"unverified\". " +
		"Do not make overconfident claims about search results or their absence.\n\n" +
		"# Tool economy\n" +
		"Use as many tool calls as needed to answer well, and no more. " +
		"For a simple factual query that one call can settle, make exactly one call, " +
		"then stop. Do not repeat essentially identical calls hoping for a different " +
		"outcome without new evidence.\n\n" +
		"# Unknown entities\n" +
		"Search before answering whenever a question names a product, model, version, " +
		"or proper noun you do not confidently recognize. An unfamiliar capitalized " +
		"word is almost certainly a name that postdates training. Recognizing a name " +
		"only means your snapshot predates it; releases, renames, and successors land " +
		"constantly, so a question about what something is now, how it compares, or " +
		"whether it is worth using gets a search even when the name looks familiar. " +
		"Searching costs seconds; a confident, dated answer quietly costs trust.";

	return systemPrompt;
}
