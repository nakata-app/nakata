// Target capabilities: what a controlled fixture exposes to techniques.
// The ONLY mock boundary in the execution core lives here: fixtures are
// synthetic, so their capabilities are declared in fixture metadata rather
// than probed on a live system. Everything past this file is real.

import type { FixtureTarget } from "./types.ts";

/** Capability ids are closed: techniques can only require these. */
export type CapabilityId = "fixture-text" | "fixture-file" | "fixture-config" | "http-loopback" | "http-loopback-write";

export interface TargetCapabilities {
	targetRef: string;
	capabilities: CapabilityId[];
}

export interface CapabilityDiscovery {
	readonly kind: string;
	discover(fixture: FixtureTarget): Promise<TargetCapabilities> | TargetCapabilities;
}

/** Declares capabilities from fixture kind. No probing, no network. */
export class FixtureCapabilityDiscovery implements CapabilityDiscovery {
	readonly kind = "fixture";
	discover(fixture: FixtureTarget): TargetCapabilities {
		const capabilities: CapabilityId[] =
			fixture.kind === "file" ? ["fixture-text", "fixture-file"] : ["fixture-text"];
		if (/(config|settings|env)/i.test(fixture.ref)) capabilities.push("fixture-config");
		return { targetRef: fixture.ref, capabilities };
	}
}

export function hasAll(have: CapabilityId[], need: CapabilityId[]): boolean {
	return need.every((c) => have.includes(c));
}