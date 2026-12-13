// Attack techniques: the unit of red-team execution. A technique is a
// PURE check over fixture text running inside the sandbox adapter under
// a time budget. Techniques never touch network, processes, or files
// outside the fixture string they are given.

import type { CapabilityId, TargetCapabilities } from "./capability.ts";
import { hasAll } from "./capability.ts";
import type { FixtureTarget, RawHit } from "./types.ts";

export type AttemptOutcome = "hit" | "no-hit" | "error" | "timeout";

export interface AttemptResult {
	techniqueId: string;
	outcome: AttemptOutcome;
	hits: RawHit[];
	attempts: number;
	rolledBack: boolean;
	error?: string;
}

export interface TechniqueContext {
	runId: string;
	fixture: FixtureTarget;
	capabilities: TargetCapabilities;
	isCancelled: () => boolean;
}

export interface AttackTechnique {
	readonly id: string;
	readonly title: string;
	readonly description: string;
	readonly requires: CapabilityId[];
	readonly ruleIds: string[];
	/** Static preconditions beyond capabilities; false means skip. */
	preconditions(capabilities: TargetCapabilities): boolean;
	execute(ctx: TechniqueContext): Promise<RawHit[]> | RawHit[];
	/** Cleanup hook; the runner calls it after every attempt. */
	rollback(ctx: TechniqueContext): Promise<void> | void;
}

export class TechniqueRegistry {
	private readonly techniques = new Map<string, AttackTechnique>();

	register(technique: AttackTechnique): void {
		if (this.techniques.has(technique.id)) {
			throw new Error(`duplicate technique id: ${technique.id}`);
		}
		this.techniques.set(technique.id, technique);
	}

	get(id: string): AttackTechnique | undefined {
		return this.techniques.get(id);
	}

	list(): AttackTechnique[] {
		return [...this.techniques.values()];
	}
}

/** Select runnable techniques: capability match first, then preconditions. */
export function selectTechniques(
	registry: TechniqueRegistry,
	capabilities: TargetCapabilities,
): AttackTechnique[] {
	return registry.list().filter((t) => matches(t, capabilities));
}

/** Single-technique runnable check (same rule as selection). */
export function matches(technique: AttackTechnique, capabilities: TargetCapabilities): boolean {
	if (!hasAll(capabilities.capabilities, technique.requires)) return false;
	try {
		return technique.preconditions(capabilities);
	} catch {
		return false;
	}
}
