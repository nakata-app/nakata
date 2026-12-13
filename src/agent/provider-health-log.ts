// Provider-health telemetry: append-only JSONL event log so we can OBSERVE what
// actually happens (which provider got sidelined, why, how long, when it
// recovered, when the selector rerouted). Without this we were guessing at the
// real failure pattern; with it we can look at ground truth.
//
// Design:
// - Off by default. Enable by setting SVELKA_PROVIDER_HEALTH_LOG to a file path.
//   Normal runs pay nothing.
// - Best-effort: a logging failure NEVER affects verification. We swallow write
//   errors (a full disk must not break a lens).
// - JSONL (one JSON object per line) so it is trivially greppable / analyzable.
// - Synchronous appendFileSync: events are tiny and rare (a failure, a reroute),
//   so the simplicity is worth more than async batching here.

import { appendFileSync } from "node:fs";
import type { ProviderType } from "../types/core.ts";
import type { FailureKind } from "./provider-health.ts";

export type HealthEventType =
	| "sidelined" // provider entered a cool-down after a qualifying failure
	| "recovered" // cool-down elapsed (or a success cleared it)
	| "reroute" // selector skipped an unhealthy provider and picked another
	| "exhausted"; // no healthy provider remained (verification degraded)

export interface HealthEvent {
	ts: string; // ISO timestamp
	event: HealthEventType;
	provider: ProviderType;
	kind?: FailureKind;
	/** For sidelined: ms the provider will stay down. */
	cooldownMs?: number;
	/** For reroute: which provider we fell through to. */
	replacement?: ProviderType;
	/** Short human reason (truncated). */
	reason?: string;
}

/** Optional in-memory sink for tests, so they can assert emitted events. */
let testSink: HealthEvent[] | undefined;

/** Route events into an array instead of disk (tests only). */
export function captureHealthEvents(sink: HealthEvent[]): void {
	testSink = sink;
}

/** Stop capturing (tests only). */
export function stopCapturingHealthEvents(): void {
	testSink = undefined;
}

function logPath(): string | undefined {
	const p = process.env.SVELKA_PROVIDER_HEALTH_LOG?.trim();
	return p ? p : undefined;
}

/** Emit one health event. Best-effort: never throws into the caller. */
export function logHealthEvent(ev: Omit<HealthEvent, "ts">): void {
	const full: HealthEvent = { ts: new Date().toISOString(), ...ev };
	if (testSink) {
		testSink.push(full);
		return;
	}
	const path = logPath();
	if (!path) return; // logging disabled
	try {
		appendFileSync(path, JSON.stringify(full) + "\n");
	} catch {
		// Swallow: telemetry must never break verification.
	}
}
