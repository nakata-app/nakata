// Sandbox adapter interface: decides WHERE a plugin check runs.
// Fail-closed: when the requested confinement is unavailable, the adapter
// reports it and the engine refuses the run instead of running unconfined.
//
// Provided adapters:
// - InProcessAdapter: runs the pure check in-process under the engine time
//   budget. Suitable for static checks (the only plugin kind today).
// - FailClosedAdapter: always unavailable; used when policy demands a
//   confinement the host cannot provide.

import type { PluginContext, SecurityTestPlugin } from "./plugins.ts";
import type { RawHit } from "./types.ts";

export interface SandboxAdapter {
	readonly kind: string;
	/** Null when usable; otherwise a human-readable reason (run refused). */
	unavailableReason(): string | null;
	execute(
		plugin: SecurityTestPlugin,
		ctx: PluginContext,
	): Promise<RawHit[]> | RawHit[];
}

export class InProcessAdapter implements SandboxAdapter {
	readonly kind = "in-process";
	unavailableReason(): string | null {
		return null;
	}
	execute(plugin: SecurityTestPlugin, ctx: PluginContext): Promise<RawHit[]> | RawHit[] {
		return plugin.run(ctx);
	}
}

export class FailClosedAdapter implements SandboxAdapter {
	readonly kind = "fail-closed";
	constructor(private readonly reason: string) {}
	unavailableReason(): string | null {
		return this.reason;
	}
	execute(): never {
		throw new Error(`sandbox unavailable: ${this.reason}`);
	}
}
