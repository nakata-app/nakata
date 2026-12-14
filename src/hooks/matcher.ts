// Tool-name matcher for PreToolUse/PostToolUse hook groups.
const cache = new Map<string, RegExp | null>();

const MAX_MATCHER_LEN = 256;
const MAX_CACHE_ENTRIES = 512;
const MAX_REPETITIONS = 100;
const MAX_GROUP_ALTERNATIONS = 8;

interface Group {
	hasAlternation: boolean;
	hasRepetition: boolean;
}

/**
 * Admit a bounded subset of JavaScript regexes. A repeated group must have
 * fixed-width alternatives-free content, and each top-level branch gets at
 * most one variable repetition. Limit the remaining backtracking between
 * alternatives inside groups, which can multiply even without quantifiers.
 */
function isSafeMatcher(pattern: string): boolean {
	const groups: Group[] = [{ hasAlternation: false, hasRepetition: false }];
	let groupAlternations = 0;
	let variableRepetitions = 0;
	let repeatable = false;
	let previousGroup: Group | undefined;
	let inClass = false;

	for (let i = 0; i < pattern.length; i++) {
		const ch = pattern[i]!;
		if (ch === "\\") {
			const escaped = pattern[++i];
			if (!escaped || (!inClass && /[1-9k]/.test(escaped))) return false;
			if (!inClass) {
				previousGroup = undefined;
				repeatable = escaped !== "b" && escaped !== "B";
			}
			continue;
		}
		if (inClass) {
			if (ch === "]") inClass = false;
			continue;
		}

		const group = groups[groups.length - 1]!;
		if (ch === "*" || ch === "+" || ch === "?" || ch === "{") {
			if (
				!repeatable ||
				previousGroup?.hasAlternation ||
				previousGroup?.hasRepetition
			)
				return false;
			let variable = true;
			if (ch === "{") {
				const bounds = /^\{(\d+)(?:(,)(\d*))?\}/.exec(pattern.slice(i));
				if (!bounds) return false;
				const min = Number(bounds[1]);
				const max = bounds[2]
					? bounds[3]
						? Number(bounds[3])
						: Infinity
					: min;
				if (
					min > MAX_REPETITIONS ||
					(max !== Infinity && max > MAX_REPETITIONS) ||
					min > max
				)
					return false;
				variable = min !== max;
				i += bounds[0].length - 1;
			}
			if (variable && ++variableRepetitions > 1) return false;
			group.hasRepetition = true;
			repeatable = false;
			if (pattern[i + 1] === "?") i++; // Lazy modifier of this quantifier.
			continue;
		}

		previousGroup = undefined;
		repeatable = false;
		switch (ch) {
			case "(":
				if (pattern[i + 1] === "?") {
					if (pattern[i + 2] !== ":") return false;
					i += 2;
				}
				groups.push({ hasAlternation: false, hasRepetition: false });
				break;
			case ")": {
				if (groups.length === 1) return false;
				const parent = groups[groups.length - 2]!;
				parent.hasAlternation ||= group.hasAlternation;
				parent.hasRepetition ||= group.hasRepetition;
				previousGroup = groups.pop();
				repeatable = true;
				break;
			}
			case "|":
				group.hasAlternation = true;
				if (groups.length === 1) variableRepetitions = 0;
				else if (++groupAlternations > MAX_GROUP_ALTERNATIONS) return false;
				break;
			case "[":
				inClass = true;
				repeatable = true;
				break;
			case "^":
			case "$":
				break;
			default:
				repeatable = true;
		}
	}
	return !inClass && groups.length === 1;
}

/**
 * Blank matchers and "*" match every tool. Supported regexes match the full
 * tool name. Invalid, overlong or unsafe patterns use exact string equality.
 */
export function matchesTool(
	matcher: string | undefined,
	toolName: string,
): boolean {
	if (matcher === undefined || matcher === "" || matcher === "*") return true;
	if (matcher.length > MAX_MATCHER_LEN) return matcher === toolName;

	let re = cache.get(matcher);
	if (re === undefined) {
		re = null;
		if (isSafeMatcher(matcher)) {
			try {
				re = new RegExp("^(?:" + matcher + ")$");
			} catch {
				// Invalid regexes use exact matching.
			}
		}
		if (cache.size >= MAX_CACHE_ENTRIES) {
			const oldest = cache.keys().next();
			if (!oldest.done) cache.delete(oldest.value);
		}
		cache.set(matcher, re);
	}

	return re === null ? matcher === toolName : re.test(toolName);
}
