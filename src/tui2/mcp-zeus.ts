/** Honest lifecycle copy for the opaque external Zeus MCP server. Native Zeus
 * dispatches real worker events; the MCP server exposes only one tool call, so
 * this describes that one call without inventing worker progress. */
export function mcpZeusCallInfo(
	name: string,
	input: unknown,
): { workerType: string; task: string; activity: string } | null {
	if (!name.startsWith("mcp__zeus__")) return null;
	const action = name.slice("mcp__zeus__".length);
	const value = (input ?? {}) as Record<string, unknown>;
	const task = typeof value.task === "string" && value.task.trim()
		? value.task.trim()
		: action.replace(/^zeus_/, "").replaceAll("_", " ");
	if (action === "zeus_run") {
		return { workerType: "MCP run", task, activity: "starting external orchestration…" };
	}
	if (action === "zeus_status") {
		return { workerType: "MCP status", task, activity: "checking external run status…" };
	}
	if (action === "zeus_tail") {
		return { workerType: "MCP tail", task, activity: "reading external run log…" };
	}
	return { workerType: "MCP Zeus", task, activity: "calling external Zeus…" };
}
