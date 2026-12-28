// Svelka ToolSearch tool, lets the model discover other tools by name/description.
// Pure, zero-LLM, zero-token substring match against the in-process tool catalog
// (ctx.toolCatalog, injected by makeExecuteTool). Unlike an LLM-ranked
// search, this is a plain case-insensitive substring filter over name+description.

import type { Tool, ToolContext, ToolResultData } from "./types.ts";

const DESC_CAP = 100;

function formatEntry(name: string, description: string): string {
	const desc = description.replace(/\s+/g, " ").trim();
	const short = desc.length > DESC_CAP ? desc.slice(0, DESC_CAP) + "..." : desc;
	return `  - ${name}: ${short}`;
}

const COMPUTER_SUBTOOL_QUERY =
	/\b(?:computer|gui|desktop|screen|screenshot|window|click|mouse|cursor|clipboard|display|notification|drag|hover|pointer|surface)\b/i;

function isDeferredComputerSubtool(name: string): boolean {
	return name.startsWith("Computer") && name !== "ComputerUse";
}

function selectToolsToAttach(query: string, matchNames: string[]): string[] {
	if (COMPUTER_SUBTOOL_QUERY.test(query)) return matchNames;
	const nonComputer = matchNames.filter((name) => !isDeferredComputerSubtool(name));
	// Avoid mutating the provider tools[] prefix with accidental Computer*
	// substring matches (e.g. ComputerSkills/ComputerWait/ComputerFind on
	// "skill"/"wait"/"find") when non-computer tools already matched.
	return nonComputer.length > 0 ? nonComputer : matchNames;
}

export const toolSearchTool: Tool = {
	name: "ToolSearch",
	description:
		"Search the available tools by a query string. Returns matching tool names " +
		"and descriptions (case-insensitive substring match over both). An empty " +
		"query lists every tool. Use this to find which tool fits a task.",
	inputSchema: {
		type: "object",
		properties: {
			query: {
				type: "string",
				description: "Substring to match against tool names and descriptions",
			},
		},
		additionalProperties: false,
	},
	readOnly: true,
	concurrencySafe: true,

	async execute(
		input: Record<string, unknown>,
		ctx: ToolContext,
	): Promise<ToolResultData> {
		const catalog = ctx.toolCatalog;
		if (!catalog || catalog.length === 0) {
			return {
				content: "Tool catalog is not available in this context.",
				isError: true,
			};
		}

		const query =
			typeof input.query === "string" ? input.query.trim().toLowerCase() : "";

		const deferred = ctx.deferredMcpServers?.() ?? [];
		const deferredNote =
			deferred.length > 0
				? `\n\nDeferred MCP (not connected; call EnableMcp): ${deferred.join(", ")}`
				: "";

		const all = catalog.map((t) => formatEntry(t.name, t.description));

		if (query.length === 0) {
			return {
				content: `${catalog.length} tools:\n${all.join("\n")}${deferredNote}`,
			};
		}

		// Explicit deferred lookup
		if (
			query === "mcp" ||
			query === "deferred" ||
			query.includes("deferred") ||
			query === "enablemcp"
		) {
			if (deferred.length === 0) {
				return {
					content:
						"No deferred MCP servers. All configured MCP servers are already connected (or none configured).",
				};
			}
			return {
				content:
					`Deferred MCP servers (call EnableMcp with server=name):\n` +
					deferred.map((n) => `  - ${n}`).join("\n"),
			};
		}

		let matches = catalog.filter(
			(t) =>
				t.name.toLowerCase().includes(query) ||
				t.description.toLowerCase().includes(query),
		);
		if (matches.length === 0) {
			const tokens = query.split(/\s+/).filter((tok) => tok.length >= 2);
			if (tokens.length > 1) {
				matches = catalog.filter((t) => {
					const nameLower = t.name.toLowerCase();
					const descLower = t.description.toLowerCase();
					return (
						tokens.some((tok) => nameLower === tok || nameLower.includes(tok)) ||
						tokens.every((tok) => nameLower.includes(tok) || descLower.includes(tok))
					);
				});
			}
		}

		// Also match deferred server names so "playwright" / "mnemonics" surface.
		const deferredHits = deferred.filter((n) => n.toLowerCase().includes(query));
		const deferredHitNote =
			deferredHits.length > 0
				? `\n\nDeferred MCP match (call EnableMcp): ${deferredHits.join(", ")}`
				: "";

		if (matches.length === 0 && deferredHits.length === 0) {
			return {
				content: `No tools matched "${query}". All tools:\n${all.join("\n")}${deferredNote}`,
			};
		}

		const rendered = matches.map((t) => formatEntry(t.name, t.description));
		// Tiered loading: attach matches to the model-visible set so they are
		// offered as full schemas starting with the next provider turn. Only
		// on real matches (never on empty-query listings, which would defeat
		// tiering). No-op when tiering is off.
		let attachNote = "";
		if (matches.length > 0 && ctx.attachVisibleTools) {
			const toAttach = selectToolsToAttach(
				query,
				matches.map((t) => t.name),
			);
			ctx.attachVisibleTools(toAttach);
			attachNote =
				`\n\nAttached ${toAttach.length} tool(s) for your next turn: ` +
				`call them by name starting with your next message (full schemas ` +
				`will be provided then).`;
		}
		const body =
			matches.length > 0
				? `${matches.length} match(es) for "${query}":\n${rendered.join("\n")}`
				: `No registered tools matched "${query}".`;
		return { content: body + attachNote + deferredHitNote + (deferredHits.length ? "" : deferredNote) };
	},
};
