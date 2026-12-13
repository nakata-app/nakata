// Svelka Advisor — status line adapter.
//
// Maps advisor lifecycle events to SHORT human status strings and forwards them
// through a caller-provided sink (the TUI/headless status path). This keeps the
// advisor decoupled from any specific UI while ensuring the user never sees a
// frozen agent during a review. Intentionally terse: one line per transition,
// no evidence/diff content.
//
// The caller wires `onStatus` to whatever the canonical status surface is (in
// the TUI, a `text`/status EngineEvent; in headless, a log line). The advisor
// core never imports the TUI.

import type { AdvisorEvent, AdvisorEventSink } from "./events.ts";

/** Turn one advisor event into a concise status line, or null to stay silent. */
export function advisorStatusLine(e: AdvisorEvent): string | null {
	switch (e.name) {
		case "advisor.review.requested":
			return "Advisor review requested";
		case "advisor.review.started":
			return "Advisor reviewing…";
		case "advisor.verdict.received": {
			const v = e.verdict ?? "?";
			const conf = typeof e.confidence === "number" ? ` (${Math.round(e.confidence * 100)}%)` : "";
			return `Advisor: ${v}${conf}`;
		}
		case "advisor.review.timeout":
			return "Advisor review timed out";
		case "advisor.review.failed":
			return "Advisor unavailable";
		// checkpoint.created / review.skipped are internal; no user-facing line
		// (skipped happens when the advisor is disabled — must stay invisible).
		default:
			return null;
	}
}

/**
 * Build an AdvisorEventSink that emits concise status lines to `onStatus`.
 * `onStatus` is the canonical status surface (TUI status event / headless log).
 * Never throws: a status failure must not break a review.
 */
export function makeStatusEventSink(onStatus: (line: string) => void): AdvisorEventSink {
	return (event: AdvisorEvent): void => {
		try {
			const line = advisorStatusLine(event);
			if (line) onStatus(line);
		} catch {
			/* status is best-effort; never let it break the review */
		}
	};
}

/** Fan-out sink: forward each event to several sinks (e.g. status + audit). */
export function teeEventSinks(...sinks: AdvisorEventSink[]): AdvisorEventSink {
	return (event: AdvisorEvent): void => {
		for (const s of sinks) {
			try {
				s(event);
			} catch {
				/* isolate a bad sink */
			}
		}
	};
}
