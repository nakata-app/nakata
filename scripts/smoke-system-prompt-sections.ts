#!/usr/bin/env bun
// Smoke test for src/constants/systemPromptSections.ts: the memoizing resolver
// for system-prompt sections. systemPromptSection / DANGEROUS_uncached... are
// factories; resolveSystemPromptSections caches by section instance so separate
// prompt builds cannot share dynamic cwd/model/tool state; clearSystemPromptSections
// resets the module-level caches. Fully hermetic (no I/O). Pure ASCII.
//
// The cache is module-level state, so each case calls clearSystemPromptSections()
// first and uses a unique section name to stay isolated. compute-call counters
// prove memoization (vs recomputation) rather than only checking returned values.
//
// Pins: the cached factory sets cacheBreak=false, the DANGEROUS factory sets it
// true; a cached section computes ONCE and the second resolve returns the cached
// value without recomputing; a cacheBreak section recomputes on every resolve; a
// section computing null caches the null (a null is NOT treated as a cache miss);
// clearSystemPromptSections() forces the next resolve to recompute; results keep
// input order and async compute is awaited.

import {
	clearSystemPromptSections,
	DANGEROUS_uncachedSystemPromptSection,
	resolveSystemPromptSections,
	systemPromptSection,
} from "../src/constants/systemPromptSections.ts";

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
const eq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

async function main(): Promise<void> {
	// ── factory shapes ─────────────────────────────────────────────────────────
	{
		const fn = (): string => "x";
		const cached = systemPromptSection("f-cached", fn);
		check("systemPromptSection sets cacheBreak=false and keeps name+compute", cached.name === "f-cached" && cached.cacheBreak === false && cached.compute === fn);
		const vol = DANGEROUS_uncachedSystemPromptSection("f-vol", fn, "needed because live");
		check("DANGEROUS_uncachedSystemPromptSection sets cacheBreak=true", vol.name === "f-vol" && vol.cacheBreak === true && vol.compute === fn);
	}

	// ── a cached section computes once, then serves the cache ──────────────────
	{
		clearSystemPromptSections();
		let calls = 0;
		const s = systemPromptSection("memo", () => { calls++; return `v${calls}`; });
		const r1 = await resolveSystemPromptSections([s]);
		const r2 = await resolveSystemPromptSections([s]);
		check("a cached section computes once across two resolves", calls === 1);
		check("the second resolve returns the cached value", eq(r1, ["v1"]) && eq(r2, ["v1"]));
	}

	// ── same-name sections from separate builds never share cached state ───────
	{
		clearSystemPromptSections();
		let firstCalls = 0;
		let secondCalls = 0;
		const first = systemPromptSection("shared-name", () => {
			firstCalls++;
			return "project-a";
		});
		const second = systemPromptSection("shared-name", () => {
			secondCalls++;
			return "project-b";
		});
		const r1 = await resolveSystemPromptSections([first]);
		const r2 = await resolveSystemPromptSections([second]);
		check(
			"same-name section instances do not leak cached state across prompt builds",
			firstCalls === 1 &&
				secondCalls === 1 &&
				eq(r1, ["project-a"]) &&
				eq(r2, ["project-b"]),
		);
	}

	// ── a cacheBreak section recomputes every resolve ──────────────────────────
	{
		clearSystemPromptSections();
		let calls = 0;
		const s = DANGEROUS_uncachedSystemPromptSection("vol", () => { calls++; return `v${calls}`; }, "live");
		const r1 = await resolveSystemPromptSections([s]);
		const r2 = await resolveSystemPromptSections([s]);
		check("a cacheBreak section recomputes on every resolve", calls === 2 && eq(r1, ["v1"]) && eq(r2, ["v2"]));
	}

	// ── a null result is cached (null is not a miss) ───────────────────────────
	{
		clearSystemPromptSections();
		let calls = 0;
		const s = systemPromptSection("nul", () => { calls++; return null; });
		const r1 = await resolveSystemPromptSections([s]);
		const r2 = await resolveSystemPromptSections([s]);
		check("a section computing null caches the null and does not recompute", calls === 1 && eq(r1, [null]) && eq(r2, [null]));
	}

	// ── clear forces a recompute ───────────────────────────────────────────────
	{
		clearSystemPromptSections();
		let calls = 0;
		const s = systemPromptSection("clr", () => { calls++; return "k"; });
		await resolveSystemPromptSections([s]);
		clearSystemPromptSections();
		await resolveSystemPromptSections([s]);
		check("clearSystemPromptSections forces the next resolve to recompute", calls === 2);
	}

	// ── order preserved + async compute awaited ────────────────────────────────
	{
		clearSystemPromptSections();
		const a = systemPromptSection("o1", async () => "A");
		const b = systemPromptSection("o2", () => "B");
		check("results keep input order and async compute is awaited", eq(await resolveSystemPromptSections([a, b]), ["A", "B"]));
	}

	console.error(`\nsmoke-system-prompt-sections: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
