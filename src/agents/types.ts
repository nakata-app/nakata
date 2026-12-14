// Agent definition types — persistent, reusable sub-agent configurations
// stored as Markdown+YAML frontmatter in .svelka/agents/*.md.
//
// Scope priority (lowest → highest):
//   user (~/.svelka/agents/) < project (.svelka/agents/) < local (.svelka/agents.local/)

/** Allowed permission modes for an agent. */
export type AgentPermissionMode =
	| "default"
	| "acceptEdits"
	| "plan"
	| "bypassPermissions";

/** How agent output is delivered to the parent. */
export type AgentIsolation = "inline" | "background";

/** An agent definition parsed from a Markdown+YAML frontmatter file. */
export interface AgentDefinition {
	/** Unique name (derived from filename, no extension). */
	name: string;
	/** Human-readable purpose (from YAML description or filename fallback). */
	description: string;
	/** Source file path (for reload/debug). */
	sourcePath: string;
	/** Target model override (optional). */
	model?: string;
	/** Tools the agent IS allowed to use (allowlist). If set, only these tools. */
	tools?: string[];
	/** Tools the agent is NOT allowed to use (denylist, added to FORBIDDEN_TOOLS). */
	disallowedTools?: string[];
	/** Permission mode. Default: "default" (parent's mode). */
	permissionMode?: AgentPermissionMode;
	/** How the agent runs. "inline" = tool result inline, "background" = async. */
	isolation?: AgentIsolation;
	/** Hard turn cap. Default: 20 (inherited from subagent maxTurns). */
	maxTurns?: number;
	/** Skills the agent can invoke (allowlist). Empty = all available. */
	skills?: string[];
	/** MCP servers the agent can access (allowlist). Empty = all available. */
	mcpServers?: string[];
	/** Agent-specific instructions appended to the system prompt. */
	instructions: string;
	/** Scope: user, project, or local. */
	scope: "user" | "project" | "local";
}
