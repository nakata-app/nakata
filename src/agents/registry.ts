// Agent registry — in-memory store of parsed agent definitions.
// Populated at startup via loadAgentDefinitions(); queried at Agent tool time
// to resolve subagent_type → AgentDefinition with tool filtering.
//
// Thread-safe: read-only after initialization (no mutation post-load).

import type { AgentDefinition } from "./types.ts";
import { loadAgentDefinitions, type LoadedAgentDefs } from "./loader.ts";

export class AgentRegistry {
	/** Name → definition map. */
	private byName = new Map<string, AgentDefinition>();
	private _scannedDirs: string[] = [];

	/** Load all agent definitions from the scope cascade. Idempotent: clears and reloads. */
	load(cwd: string, home?: string): void {
		const result: LoadedAgentDefs = loadAgentDefinitions(cwd, home);
		this.byName.clear();
		for (const def of result.definitions) {
			this.byName.set(def.name, def);
		}
		this._scannedDirs = result.scannedDirs;
	}

	/** Get a definition by name. */
	get(name: string): AgentDefinition | undefined {
		return this.byName.get(name);
	}

	/** All loaded definitions. */
	all(): AgentDefinition[] {
		return [...this.byName.values()];
	}

	/** Directories scanned (for watchers/reload). */
	get scannedDirs(): string[] {
		return [...this._scannedDirs];
	}

	/** Number of loaded definitions. */
	get size(): number {
		return this.byName.size;
	}
}

/** Singleton — loaded once at entrypoint, shared across all agent spawns. */
export const agentRegistry = new AgentRegistry();
