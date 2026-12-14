import { type AutocompleteContext, type AutocompleteResult, computeAutocomplete } from "./autocomplete.ts";

/** Animation frames must not synchronously reread the same directory. Tool
 * results invalidate immediately; a short expiry also picks up external edits. */
export function createAutocompleteCache(
	commandNames: string[],
	listDir: AutocompleteContext["listDir"],
	now: () => number = Date.now,
) {
	let cached: { line: string; cursor: number; expiresAt: number; result: AutocompleteResult } | undefined;
	return {
		compute(line: string, cursor: number): AutocompleteResult {
			const time = now();
			if (cached && cached.line === line && cached.cursor === cursor && time < cached.expiresAt) {
				return cached.result;
			}
			const result = computeAutocomplete({ line, cursor, commandNames, listDir });
			cached = { line, cursor, expiresAt: time + 1000, result };
			return result;
		},
		invalidate() { cached = undefined; },
	};
}
