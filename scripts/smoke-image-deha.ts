#!/usr/bin/env bun
// Smoke test: the deterministic half of the görsel deha (visual-genius) layer,
// enhancePrompt() in src/image/studio.ts. Pure + model-aware: it appends only
// the quality axes a prompt is MISSING, leaving user-covered axes untouched so
// pose/style variety survives. No LLM, no network.

import { enhancePrompt, QUALITY_AXES, type StudioModel } from "../src/image/studio.ts";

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

async function main(): Promise<void> {
	const AXES = QUALITY_AXES.length; // 4

	// ── empty prompt: every axis added, no leading comma ──────────────────────
	{
		const r = enhancePrompt("", "nakata");
		check("empty prompt is changed", r.changed);
		check("empty prompt adds every axis", r.added.length === AXES);
		check("empty prompt has no leading comma", !r.enhanced.startsWith(","));
		check("empty prompt joins cues cleanly", r.enhanced === r.added.join(", "));
	}

	// ── already-rich prompt: nothing added, prompt untouched ──────────────────
	{
		const rich =
			"a woman in soft natural lighting, 85mm lens shallow depth of field, " +
			"ultra-detailed sharp focus, balanced rule of thirds composition";
		const r = enhancePrompt(rich, "nakata-pro");
		check("rich prompt is unchanged", !r.changed);
		check("rich prompt adds nothing", r.added.length === 0);
		check("rich prompt returns input verbatim (trimmed)", r.enhanced === rich);
	}

	// ── partial: user covered lighting only → other 3 axes added ──────────────
	{
		const r = enhancePrompt("a red dress in golden hour light", "nakata");
		check("partial prompt is changed", r.changed);
		check("partial prompt adds exactly the 3 missing axes", r.added.length === AXES - 1);
		check(
			"covered axis (lighting) is NOT re-added",
			!r.added.some((c) => c.toLowerCase().includes("lighting")),
		);
	}

	// ── model-aware: same gap, different cue per backend ──────────────────────
	{
		const pro = enhancePrompt("a portrait", "nakata-pro");
		const gpt = enhancePrompt("a portrait", "gpt-2");
		check("nakata-pro emits an 85mm lens cue", pro.added.some((c) => c.includes("85mm")));
		check("gpt-2 emits a stylized cue instead", gpt.added.some((c) => c.includes("stylized")));
		check("the two models differ on the same prompt", pro.enhanced !== gpt.enhanced);
	}

	// ── word-boundary: "mm" fires on "85mm" but "lit" must NOT fire inside a word
	{
		const lens = enhancePrompt("a subject at 85mm", "nakata");
		check(
			'"85mm" counts as the lens axis (not re-added)',
			!lens.added.some((c) => c.toLowerCase().includes("lens")),
		);
		// "abolition" contains the substring "lit" but must not satisfy the lighting axis.
		const boundary = enhancePrompt("a poster about abolition", "nakata");
		check(
			'"abolition" does NOT satisfy the lighting axis',
			boundary.added.some((c) => c.toLowerCase().includes("lighting")),
		);
	}

	// ── trailing punctuation: no doubled comma at the seam ────────────────────
	{
		const r = enhancePrompt("a red dress,", "nakata");
		check("trailing comma is not doubled", !r.enhanced.includes(",,") && !/,\s*,/.test(r.enhanced));
		check("cues still appended after a trailing comma", r.changed);
	}

	// ── every axis cue is defined for every model (no undefined at the seam) ───
	{
		const models: StudioModel[] = ["nakata-pro", "nakata", "gpt-2"];
		let allDefined = true;
		for (const a of QUALITY_AXES) for (const m of models) if (!a.cue[m]) allDefined = false;
		check("every axis has a cue for every model", allDefined);
	}

	console.error(`\nsmoke-image-deha: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
