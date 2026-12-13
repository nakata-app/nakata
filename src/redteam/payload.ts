// Payload abstraction. Payloads here are DETERMINISTIC synthetic canary
// markers planted into fixture COPIES to prove the execution pipeline
// end to end. No exploit strings, no credentials, no RCE material.

import type { CapabilityId } from "./capability.ts";

export type PayloadKind = "canary-marker";

export interface Payload {
	readonly id: string;
	readonly kind: PayloadKind;
	readonly marker: string;
	readonly requires: CapabilityId[];
	readonly description: string;
}

export interface PayloadResult {
	payloadId: string;
	/** Fixture copy carrying the planted marker. */
	armedFixtureRef: string;
	armedContent: string;
}

/** Deterministic canary: same id always yields the same marker. */
export function canaryPayload(id: string, requires: CapabilityId[] = ["fixture-text"]): Payload {
	return {
		id,
		kind: "canary-marker",
		marker: `REDTEAM-CANARY-${id.toUpperCase().replace(/[^A-Z0-9]/g, "-")}`,
		requires,
		description: "Synthetic detection marker for pipeline self-test.",
	};
}

export function payloadCompatible(payload: Payload, have: CapabilityId[]): boolean {
	return payload.requires.every((c) => have.includes(c));
}

/** Plant the marker into a fixture copy. The original is never mutated. */
export function armPayload(payload: Payload, ref: string, content: string): PayloadResult {
	return {
		payloadId: payload.id,
		armedFixtureRef: `${ref}#${payload.id}`,
		armedContent: `${content}\n// ${payload.marker}\n`,
	};
}
