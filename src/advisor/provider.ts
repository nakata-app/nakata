// Svelka Advisor — provider abstraction (transport seam).
//
// An AdvisorProvider turns a checkpoint into a verdict. The core harness ONLY
// knows this interface; it never learns how the verdict was obtained. That keeps
// the design transport-independent: today a human/manual provider, next a
// ChatGPT browser+MCP provider, later anything — the core stays untouched.
//
//   AdvisorProvider
//   ├── ManualAdvisorProvider          (this file — no browser, fully testable)
//   └── ChatGPTBrowserAdvisorProvider  (M2, separate isolated adapter)
//
// A provider MUST NOT mutate the repo. Providers are the "reason about it" half;
// the worker is the "do it" half. See docs/plans/2026-08-15-advisor-bridge.md.

import type {
	AdvisorCheckpoint,
	AdvisorRequestOptions,
	AdvisorVerdict,
} from "./types.ts";

export interface AdvisorProvider {
	/** Stable id used in config + events (e.g. "manual", "chatgpt-browser"). */
	readonly id: string;
	/**
	 * Produce a verdict for a checkpoint. Implementations MUST honour
	 * options.signal (cancellation) and options.timeoutMs, and must reject
	 * rather than hang so the runner can apply failureMode.
	 */
	requestReview(
		checkpoint: AdvisorCheckpoint,
		options?: AdvisorRequestOptions,
	): Promise<AdvisorVerdict>;
}

/**
 * How the manual provider obtains a verdict. Injected so the same provider works
 * in a TUI (prompt the user), in tests (return a canned verdict), and in a
 * headless flow (read from a file/pipe). No UI coupling in this module.
 */
export type ManualVerdictSource = (
	checkpoint: AdvisorCheckpoint,
	options: AdvisorRequestOptions,
) => Promise<AdvisorVerdict>;

/**
 * Provider that defers to an external/human advisor via an injected source.
 * This is the M1 provider: it exercises the entire harness (checkpoint → verdict
 * → worker reaction) with ZERO browser dependency. It also serves as the manual
 * fallback if an automated provider is unavailable.
 */
export class ManualAdvisorProvider implements AdvisorProvider {
	readonly id = "manual";
	constructor(private readonly source: ManualVerdictSource) {}

	async requestReview(
		checkpoint: AdvisorCheckpoint,
		options: AdvisorRequestOptions = {},
	): Promise<AdvisorVerdict> {
		if (options.signal?.aborted) {
			throw new Error("ManualAdvisorProvider: aborted before review");
		}
		const verdict = await this.source(checkpoint, options);
		// Defensive: never let a source hand back a verdict for the wrong checkpoint.
		if (verdict.checkpointId !== checkpoint.id) {
			throw new Error(
				`ManualAdvisorProvider: verdict checkpointId "${verdict.checkpointId}" ` +
					`does not match "${checkpoint.id}"`,
			);
		}
		return { ...verdict, provider: verdict.provider ?? this.id };
	}
}
