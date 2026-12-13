// Plugin interface: the extension point for future security tests.
// A plugin is a PURE static check over fixture text. It must not execute
// the fixture, touch the network, or write files. The engine enforces a
// per-case time budget; the sandbox adapter (sandbox-adapter.ts) decides
// WHERE the check runs.

import type { FixtureTarget, RawHit } from "./types.ts";

export interface PluginContext {
	runId: string;
	fixture: FixtureTarget;
	/** Cooperative abort: plugins doing chunked work should poll this. */
	isCancelled: () => boolean;
}

export interface SecurityTestPlugin {
	readonly id: string;
	readonly title: string;
	readonly description: string;
	readonly ruleIds: string[];
	run(ctx: PluginContext): Promise<RawHit[]> | RawHit[];
}

export class PluginRegistry {
	private readonly plugins = new Map<string, SecurityTestPlugin>();

	register(plugin: SecurityTestPlugin): void {
		if (this.plugins.has(plugin.id)) {
			throw new Error(`duplicate plugin id: ${plugin.id}`);
		}
		this.plugins.set(plugin.id, plugin);
	}

	get(id: string): SecurityTestPlugin | undefined {
		return this.plugins.get(id);
	}

	list(): SecurityTestPlugin[] {
		return [...this.plugins.values()];
	}
}
