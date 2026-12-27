import type { EpisodeOutcomeStatus } from "../evolution/types.ts";
import type { FetchLike } from "./mnemonics-turn.ts";
import { trackMemoryOperation } from "./pending.ts";

const DEFAULT_TIMEOUT_MS = 500;

export interface MemoryFeedbackOptions {
	ids: number[];
	success: boolean;
	signal?: AbortSignal;
	fetchImpl?: FetchLike;
	url?: string;
	timeoutMs?: number;
}

export interface MemoryFeedbackResult {
	updated: number;
	missing: number;
}

export function feedbackSuccessForOutcome(
	outcome: EpisodeOutcomeStatus | undefined,
): boolean | null {
	if (outcome === "VERIFIED") return true;
	if (outcome === "FAILED") return false;
	return null;
}

export function memoryIdsSurfacedInPrompt(promptSection: string): number[] {
	const ids = [...promptSection.matchAll(/^- \[id=(\d+)(?:\s|\])/gm)]
		.map((match) => Number.parseInt(match[1] ?? "", 10))
		.filter((id) => Number.isInteger(id) && id > 0);
	return [...new Set(ids)];
}

export function recordMemoryFeedback(
	options: MemoryFeedbackOptions,
): Promise<MemoryFeedbackResult | null> {
	return trackMemoryOperation(recordMemoryFeedbackRequest(options));
}

async function recordMemoryFeedbackRequest(
	options: MemoryFeedbackOptions,
): Promise<MemoryFeedbackResult | null> {
	if (process.env.SVELKA_MEMORY_FEEDBACK === "0") return null;
	const root = (
		options.url ??
		process.env.SVELKA_MNEMONICS_URL?.trim() ??
		""
	).replace(/\/+$/, "");
	const ids = [...new Set(options.ids.filter((id) => Number.isInteger(id) && id > 0))];
	if (!root || ids.length === 0) return null;

	const parsedTimeout =
		options.timeoutMs ??
		Number.parseInt(process.env.SVELKA_MEMORY_FEEDBACK_TIMEOUT_MS ?? "", 10);
	const timeoutMs =
		Number.isFinite(parsedTimeout) && parsedTimeout > 0
			? parsedTimeout
			: DEFAULT_TIMEOUT_MS;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	const onAbort = (): void => controller.abort(options.signal?.reason);
	options.signal?.addEventListener("abort", onAbort, { once: true });

	try {
		const response = await (options.fetchImpl ?? fetch)(`${root}/feedback`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ ids: ids.slice(0, 100), success: options.success, source: "nakata" }),
			signal: controller.signal,
		});
		if (!response.ok) return null;
		const body = (await response.json()) as Record<string, unknown>;
		return {
			updated: typeof body.updated === "number" ? body.updated : 0,
			missing: typeof body.missing === "number" ? body.missing : 0,
		};
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", onAbort);
	}
}
