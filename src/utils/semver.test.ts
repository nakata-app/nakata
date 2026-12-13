import { describe, expect, test } from "bun:test";
import {
	compareSemverFallback,
	gt,
	gte,
	lt,
	lte,
	order,
	satisfies,
	satisfiesSemverFallback,
} from "./semver.ts";

describe("semver helpers (Bun.semver + zero-dep fallback parity)", () => {
	const pairs: Array<[string, string, -1 | 0 | 1]> = [
		["2.0.0", "1.0.0", 1],
		["1.0.0", "1.0.0", 0],
		["1.0.1", "1.0.0", 1],
		["1.1.0", "1.0.9", 1],
		["1.0.0", "1.0.0-alpha", 1],
		["1.0.0-alpha", "1.0.0", -1],
		["1.0.0-beta", "1.0.0-alpha", 1],
		["1.0.0-alpha.2", "1.0.0-alpha.10", -1],
		["0.9.9", "1.0.0", -1],
	];

	test("order and fallback comparator agree on every version pair", () => {
		for (const [a, b, expected] of pairs) {
			expect(order(a, b)).toBe(expected);
			expect(compareSemverFallback(a, b)).toBe(expected);
			expect(gt(a, b)).toBe(expected === 1);
			expect(gte(a, b)).toBe(expected >= 0);
			expect(lt(a, b)).toBe(expected === -1);
			expect(lte(a, b)).toBe(expected <= 0);
		}
	});

	test("satisfies and fallback range matcher agree on caret, tilde, wildcard, and compound ranges", () => {
		const cases: Array<[string, string, boolean]> = [
			["1.2.3", "^1.0.0", true],
			["2.0.0", "^1.0.0", false],
			["0.2.5", "^0.2.3", true],
			["0.3.0", "^0.2.3", false],
			["1.2.3", "~1.2.0", true],
			["1.3.0", "~1.2.0", false],
			["1.2.3", "1.x", true],
			["2.0.0", "1.x", false],
			["1.2.3", ">=1.0.0 <2.0.0", true],
			["2.0.0", ">=1.0.0 <2.0.0", false],
			["1.2.3", "1.2.3", true],
			["2.1.0", "^1.0.0 || ^2.0.0", true],
		];
		for (const [ver, range, expected] of cases) {
			expect(satisfies(ver, range)).toBe(expected);
			expect(satisfiesSemverFallback(ver, range)).toBe(expected);
		}
	});
});
