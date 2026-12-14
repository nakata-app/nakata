#!/usr/bin/env bun
// Smoke test for src/utils/semver.ts: the version comparison helpers gt/gte/lt/lte,
// order, and satisfies. 0 coverage before this. Under Bun these delegate to
// Bun.semver (the production path here); the npm-semver fallback only runs off-Bun
// and is not reachable from this test (noted in HANDOFF). Beyond concrete cases this
// pins the cross-function INVARIANTS that must hold for every pair: order is the
// single source of truth and gt/gte/lt/lte are consistent with it and with each
// other's mirror (gt(a,b) === lt(b,a)). ASCII-only source (version strings are ASCII).

import { gt, gte, lt, lte, order, satisfies } from "../src/utils/semver.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

function main(): void {
	// ---- gt ----
	check("gt: 2.0.0 > 1.0.0", gt("2.0.0", "1.0.0") === true);
	check("gt: equal versions are not greater", gt("1.0.0", "1.0.0") === false);
	check("gt: a patch bump is greater", gt("1.0.1", "1.0.0") === true);
	check("gt: a minor bump beats a high patch", gt("1.1.0", "1.0.9") === true);
	check("gt: a release is greater than its prerelease", gt("1.0.0", "1.0.0-alpha") === true);
	check("gt: beta > alpha (prerelease ordering)", gt("1.0.0-beta", "1.0.0-alpha") === true);
	check("gt: a lesser version is not greater", gt("1.0.0", "2.0.0") === false);

	// ---- gte ----
	check("gte: equal versions are >=", gte("1.2.3", "1.2.3") === true);
	check("gte: a greater version is >=", gte("2.0.0", "1.0.0") === true);
	check("gte: a lesser version is not >=", gte("1.0.0", "2.0.0") === false);

	// ---- lt ----
	check("lt: 1.0.0 < 2.0.0", lt("1.0.0", "2.0.0") === true);
	check("lt: equal versions are not less", lt("1.0.0", "1.0.0") === false);
	check("lt: a prerelease is less than its release", lt("1.0.0-alpha", "1.0.0") === true);

	// ---- lte ----
	check("lte: equal versions are <=", lte("1.2.3", "1.2.3") === true);
	check("lte: a lesser version is <=", lte("1.0.0", "2.0.0") === true);
	check("lte: a greater version is not <=", lte("2.0.0", "1.0.0") === false);

	// ---- order ----
	check("order: lesser yields -1", order("1.0.0", "2.0.0") === -1);
	check("order: equal yields 0", order("1.2.3", "1.2.3") === 0);
	check("order: greater yields 1", order("2.0.0", "1.0.0") === 1);
	check("order: prerelease sorts before its release (-1)", order("1.0.0-alpha", "1.0.0") === -1);

	// ---- satisfies (ranges) ----
	check("satisfies: 1.2.3 in ^1.0.0", satisfies("1.2.3", "^1.0.0") === true);
	check("satisfies: 2.0.0 NOT in ^1.0.0", satisfies("2.0.0", "^1.0.0") === false);
	check("satisfies: 1.2.3 in ~1.2.0", satisfies("1.2.3", "~1.2.0") === true);
	check("satisfies: 1.3.0 NOT in ~1.2.0", satisfies("1.3.0", "~1.2.0") === false);
	check("satisfies: 1.2.3 in 1.x", satisfies("1.2.3", "1.x") === true);
	check("satisfies: 2.0.0 NOT in 1.x", satisfies("2.0.0", "1.x") === false);
	check("satisfies: 1.2.3 in a compound range", satisfies("1.2.3", ">=1.0.0 <2.0.0") === true);
	check("satisfies: exact match range", satisfies("1.2.3", "1.2.3") === true);

	// ---- cross-function invariants (must hold for every pair) ----
	const pairs: Array<[string, string]> = [
		["1.0.0", "2.0.0"],
		["2.0.0", "1.0.0"],
		["1.2.3", "1.2.3"],
		["1.0.0", "1.0.0-alpha"],
		["1.0.0-alpha", "1.0.0-beta"],
		["1.0.1", "1.0.0"],
		["0.9.9", "1.0.0"],
	];
	let invariantOk = true;
	for (const [a, b] of pairs) {
		const o = order(a, b);
		if (gt(a, b) !== (o === 1)) invariantOk = false;
		if (lt(a, b) !== (o === -1)) invariantOk = false;
		if (gte(a, b) !== (o >= 0)) invariantOk = false;
		if (lte(a, b) !== (o <= 0)) invariantOk = false;
		// mirror symmetry
		if (gt(a, b) !== lt(b, a)) invariantOk = false;
		if (gte(a, b) !== lte(b, a)) invariantOk = false;
		// order is antisymmetric
		if (order(a, b) !== -order(b, a)) invariantOk = false;
	}
	check("invariants: gt/gte/lt/lte are consistent with order and each other's mirror", invariantOk);

	console.error(`\nsmoke-semver: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
