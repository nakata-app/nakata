// Svelka Advisor — manual verdict sources.
//
// The ManualAdvisorProvider is transport-agnostic: it defers to a
// ManualVerdictSource. This module supplies concrete, NON-BLOCKING sources for
// non-interactive contexts (headless) so activating the advisor there can never
// deadlock the worker.
//
//   readManualVerdictFromEnv(): polls a verdict file whose path is given by
//   SVELKA_ADVISOR_VERDICT_FILE. The file holds a fenced <SVELKA_ADVISOR_VERDICT>
//   block (the same strict schema the browser fallback uses). Bounded by the
//   review timeout + AbortSignal. If the env var is unset, returns undefined so
//   the runtime factory keeps the advisor OFF in headless rather than blocking.
//
// Interactive sources (TUI prompt) live with the TUI wiring, not here.

import { existsSync, readFileSync } from "node:fs";
import type { ManualVerdictSource } from "./provider.ts";
import { parseVerdict } from "./verdict-schema.ts";

const POLL_MS = 200;

/**
 * A manual source that reads a fenced verdict from a file. Returns undefined
 * (source unavailable) when SVELKA_ADVISOR_VERDICT_FILE is not set — the factory
 * then leaves the advisor inactive instead of waiting forever.
 */
export function readManualVerdictFromEnv(): ManualVerdictSource | undefined {
	const file = process.env.SVELKA_ADVISOR_VERDICT_FILE;
	if (!file) return undefined;
	return readManualVerdictFromFile(file);
}

/** A manual source that polls `file` for a valid fenced verdict for the checkpoint. */
export function readManualVerdictFromFile(file: string): ManualVerdictSource {
	return async (checkpoint, options) => {
		const timeoutMs = options.timeoutMs ?? 180_000;
		const deadline = Date.now() + timeoutMs;
		return new Promise((resolve, reject) => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const done = (): void => {
				if (timer) clearTimeout(timer);
				options.signal?.removeEventListener("abort", onAbort);
			};
			const onAbort = (): void => {
				done();
				reject(new Error("manual verdict wait aborted"));
			};
			if (options.signal?.aborted) return onAbort();
			options.signal?.addEventListener("abort", onAbort, { once: true });

			const tick = (): void => {
				if (existsSync(file)) {
					const raw = readFileSync(file, "utf8");
					const parsed = parseVerdict(raw, checkpoint.id, "manual");
					if (parsed.ok) {
						done();
						resolve(parsed.verdict);
						return;
					}
					// A file that exists but does not (yet) contain a valid verdict for
					// THIS checkpoint is ignored until it does, or we time out.
				}
				if (Date.now() >= deadline) {
					done();
					reject(new Error(`manual verdict timeout after ${timeoutMs}ms`));
					return;
				}
				timer = setTimeout(tick, POLL_MS);
			};
			timer = setTimeout(tick, POLL_MS);
		});
	};
}
