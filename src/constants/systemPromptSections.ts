// PORT-NOTE: Original imported clearBetaHeaderLatches, clearSystemPromptSectionState,
// getSystemPromptSectionCache, setSystemPromptSectionCacheEntry from
// '../bootstrap/state.js'. That module does not exist here either. Keep the
// memoization local to each section object: getSystemPrompt() constructs fresh
// section objects per build, so values from one cwd/model/tool-set can never be
// reused by another build. clearBetaHeaderLatches is a no-op stub since the
// beta-header latch system is not present.

type ComputeFn = () => string | null | Promise<string | null>;

type SystemPromptSection = {
	name: string;
	compute: ComputeFn;
	cacheBreak: boolean;
};

// Cache by SECTION INSTANCE, not by section name. Names repeat across prompt
// builds, while the captured cwd/model/tool-set may differ. Keying by name leaks
// one build's dynamic state into the next. A WeakMap preserves memoization when
// the same section object is resolved repeatedly without retaining old builds.
let _sectionCache = new WeakMap<SystemPromptSection, string | null>();
const _latestByName = new Map<string, string | null>();

/** Read-only diagnostics: undefined means unresolved, null means resolved empty. */
export function peekSystemPromptSection(name: string): string | null | undefined {
	return _latestByName.get(name);
}

/**
 * Create a memoized system prompt section.
 * Computed once, cached until /clear or /compact.
 */
export function systemPromptSection(
	name: string,
	compute: ComputeFn,
): SystemPromptSection {
	return { name, compute, cacheBreak: false };
}

/**
 * Create a volatile system prompt section that recomputes every turn.
 * This WILL break the prompt cache when the value changes.
 * Requires a reason explaining why cache-breaking is necessary.
 */
export function DANGEROUS_uncachedSystemPromptSection(
	name: string,
	compute: ComputeFn,
	_reason: string,
): SystemPromptSection {
	return { name, compute, cacheBreak: true };
}

/**
 * Resolve all system prompt sections, returning prompt strings.
 */
export async function resolveSystemPromptSections(
	sections: SystemPromptSection[],
): Promise<(string | null)[]> {
	return Promise.all(
		sections.map(async (s) => {
			if (!s.cacheBreak && _sectionCache.has(s)) {
				return _sectionCache.get(s) ?? null;
			}
			const value = await s.compute();
			_sectionCache.set(s, value);
			_latestByName.set(s.name, value);
			return value;
		}),
	);
}

/**
 * Clear all system prompt section state. Called on /clear and /compact.
 */
export function clearSystemPromptSections(): void {
	_sectionCache = new WeakMap<SystemPromptSection, string | null>();
	_latestByName.clear();
}
