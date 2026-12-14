import type { LocalCommand } from "../types.ts";

// "30s" | "5m" | "2h" | "1d" -> milliseconds, or null if it isn't a clean
// <number><unit> interval. A bare number (no unit) is treated as minutes.
export function parseInterval(token: string): number | null {
	const m = /^(\d+)([smhd]?)$/.exec(token);
	if (!m) return null;
	const n = parseInt(m[1]!, 10);
	if (n <= 0) return null;
	switch (m[2] || "m") {
		case "s":
			return n * 1000;
		case "m":
			return n * 60_000;
		case "h":
			return n * 3_600_000;
		case "d":
			return n * 86_400_000;
		default:
			return null;
	}
}

// Result of parsing /loop args (shared between TUI handler and smoke tests).
export interface LoopArgs {
	prompt: string;
	intervalMs: number | null;
	checkpoint: boolean;
}

/**
 * Parse the args portion of a /loop command (everything after "/loop ").
 *
 * rawAfter: the full text after "/loop " (e.g. "--checkpoint 5m run tests")
 * args:     whitespace-split tokens of rawAfter
 *
 * --checkpoint flag is extracted first; then the existing interval + prompt
 * logic runs on the remaining tokens unchanged.
 */
export function parseLoopArgs(rawAfter: string, args: string[]): LoopArgs {
	// --checkpoint is a LEADING flag only: recognize it solely as the first token,
	// never mid-prompt. indexOf() + a global replace matched it ANYWHERE, so
	// "/loop echo --checkpoint done" silently enabled checkpoint mode AND deleted
	// the word from the prompt.
	const checkpoint = args[0] === "--checkpoint";
	let remaining = args.slice();
	let rawRemaining = rawAfter;
	if (checkpoint) {
		remaining = args.slice(1);
		// Strip only the LEADING "--checkpoint" (and its trailing whitespace).
		rawRemaining = rawAfter.replace(/^\s*--checkpoint\s*/, "");
	}

	const intervalMs = remaining.length > 0 ? parseInterval(remaining[0] ?? "") : null;
	const prompt =
		intervalMs === null
			? rawRemaining.trim()
			: rawRemaining.replace(/^\S+\s*/, "").trim();

	return { prompt, intervalMs, checkpoint };
}

export const loopCommand: LocalCommand = {
	type: "local",
	name: "loop",
	description:
		"Re-run a prompt on a fixed interval (e.g. /loop 5m run the tests). /loop stop cancels; /loop alone shows status.",
	// The TUI owns the timer (only it can re-submit prompts); headless is a single
	// query, so looping is meaningless there and we say so instead of faking it.
	interactiveOnly: true,
	async execute() {
		return {
			content:
				"/loop repeats a prompt on an interval inside the TUI. Examples:\n" +
				"  /loop 5m run the tests   (re-fire every 5 minutes)\n" +
				"  /loop run the tests      (re-fire when idle, no fixed interval)\n" +
				"  /loop stop               (cancel the active loop)\n" +
				"  /loop                    (show the active loop)\n" +
				"It has no effect in headless (-p): a single query can't loop.",
		};
	},
};
