// Agent definition loader — parses Markdown+YAML frontmatter files
// from .svelka/agents/*.md (user, project, and local scopes).
//
// Frontmatter format:
//   ...
//
// Per-agent memory: .svelka/agents/memory/<agent-name>/MEMORY.md
// Read at spawn time and prepended to the agent's system prompt.
// Scope cascade: local memory > project memory > user memory (first found wins).

import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { runtimeHome } from "../profile/runtime.ts";
import { legacySvelkaStateHome, nakataStateHome } from "../compat/nakata-storage.ts";
import type {
	AgentDefinition,
	AgentPermissionMode,
	AgentIsolation,
} from "./types.ts";

// ── Frontmatter parsing ────────────────────────────────────────────────────────

const FRONTMATTER_RE = /^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/;

/** Parse a simple YAML-like flat key: value mapping (no nesting, no arrays). */
function parseFlatYaml(raw: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const line of raw.split("\n")) {
		const m = line.match(/^([a-zA-Z_][a-zA-Z0-9_]*)\s*:\s*(.*?)\s*$/);
		if (m) out[m[1]] = m[2];
	}
	return out;
}

/** Parse a comma-separated string of tool names into a deduplicated array. */
function parseToolList(raw: string | undefined): string[] | undefined {
	if (!raw) return undefined;
	const list = raw
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	return list.length > 0 ? [...new Set(list)] : undefined;
}

/** Parse and validate permissionMode. */
function parsePermissionMode(
	raw: string | undefined,
): AgentPermissionMode | undefined {
	if (!raw) return undefined;
	const modes = new Set<string>([
		"default",
		"acceptEdits",
		"plan",
		"bypassPermissions",
	]);
	return modes.has(raw) ? (raw as AgentPermissionMode) : undefined;
}

/** Parse isolation mode. */
function parseIsolation(raw: string | undefined): AgentIsolation | undefined {
	if (!raw) return undefined;
	return raw === "background" ? "background" : "inline";
}

/** Parse one agent definition file. Returns null on parse failure (no frontmatter). */
export function parseAgentFile(
	path: string,
	scope: "user" | "project" | "local",
): AgentDefinition | null {
	const content = readFileSync(path, "utf-8");
	const match = content.match(FRONTMATTER_RE);
	if (!match) return null;

	const [, rawMeta, instructions] = match;
	const meta = parseFlatYaml(rawMeta);
	const name = meta.name || basename(path, extname(path));

	return {
		name,
		description: meta.description || name,
		sourcePath: path,
		model: meta.model || undefined,
		tools: parseToolList(meta.tools),
		disallowedTools: parseToolList(meta.disallowedTools),
		permissionMode: parsePermissionMode(meta.permissionMode),
		isolation: parseIsolation(meta.isolation),
		maxTurns: meta.maxTurns
			? parseInt(meta.maxTurns, 10) || undefined
			: undefined,
		skills: parseToolList(meta.skills),
		mcpServers: parseToolList(meta.mcpServers),
		instructions: instructions.trim(),
		scope,
	};
}

// ── Directory scanning ─────────────────────────────────────────────────────────

/** Scan a directory for *.md files and parse them as agent definitions. */
function scanDir(
	dir: string,
	scope: "user" | "project" | "local",
): AgentDefinition[] {
	try {
		if (!statSync(dir).isDirectory()) return [];
	} catch {
		return [];
	}

	const defs: AgentDefinition[] = [];
	for (const entry of readdirSync(dir)) {
		if (!entry.endsWith(".md")) continue;
		const fullPath = join(dir, entry);
		try {
			if (!statSync(fullPath).isFile()) continue;
		} catch {
			continue;
		}
		const def = parseAgentFile(fullPath, scope);
		if (def) defs.push(def);
	}
	return defs;
}

// ── Full loader ────────────────────────────────────────────────────────────────

export interface LoadedAgentDefs {
	/** All parsed agent definitions, scope-priority deduplicated by name. */
	definitions: AgentDefinition[];
	/** Paths to all scanned directories (for watchers/reloads). */
	scannedDirs: string[];
}

/**
 * Load all agent definitions from the scope cascade:
 *   user (~/.nakata/agents/) < project (.nakata/agents/) < local (.nakata/agents.local/), with legacy .svelka fallback
 *
 * Higher scope wins on name conflict.
 */
export function loadAgentDefinitions(
	cwd: string,
	home: string = runtimeHome(),
): LoadedAgentDefs {
	const scannedDirs: string[] = [];
	const byName = new Map<string, AgentDefinition>();

	const scopedDirs: Array<{ dir: string; source: "user" | "project" | "local" }> = [
		{ dir: join(legacySvelkaStateHome(home), "agents"), source: "user" },
		{ dir: join(nakataStateHome(home), "agents"), source: "user" },
		{ dir: join(cwd, ".svelka", "agents"), source: "project" },
		{ dir: join(cwd, ".nakata", "agents"), source: "project" },
		{ dir: join(cwd, ".svelka", "agents.local"), source: "local" },
		{ dir: join(cwd, ".nakata", "agents.local"), source: "local" },
	];
	for (const { dir, source } of scopedDirs) {
		scannedDirs.push(dir);
		for (const def of scanDir(dir, source)) byName.set(def.name, def);
	}

	return {
		definitions: [...byName.values()].sort((a, b) =>
			a.name.localeCompare(b.name),
		),
		scannedDirs,
	};
}

// ── Per-agent memory ───────────────────────────────────────────────────────────

/**
 * Read per-agent persistent memory from the scope cascade.
 *
 * Convention: .nakata/agents/memory/<agentName>/MEMORY.md (legacy .svelka fallback)
 * Scope priority (first found wins): local > project > user.
 */
export function readAgentMemory(
	agentName: string,
	cwd: string,
	home: string = runtimeHome(),
): string | undefined {
	const filename = "MEMORY.md";
	const dirs = [
		join(cwd, ".nakata", "agents.local", "memory", agentName, filename),
		join(cwd, ".svelka", "agents.local", "memory", agentName, filename),
		join(cwd, ".nakata", "agents", "memory", agentName, filename),
		join(cwd, ".svelka", "agents", "memory", agentName, filename),
		join(nakataStateHome(home), "agents", "memory", agentName, filename),
		join(legacySvelkaStateHome(home), "agents", "memory", agentName, filename),
	];
	for (const path of dirs) {
		try {
			if (existsSync(path)) {
				return readFileSync(path, "utf-8").trim() || undefined;
			}
		} catch {
			// permission errors: skip this scope
		}
	}
	return undefined;
}
