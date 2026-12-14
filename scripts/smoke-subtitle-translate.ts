#!/usr/bin/env bun
// Smoke test: subtitle translation (src/subtitle/translate.ts). The LLM is an
// injected Completer, so the whole two-pass flow (glossary → translate → condense
// → audit) is exercised with a FAKE completer, no network, no LLM call, no money.
// Only providerCompleter() touches a real provider and is intentionally not run here.

import {
	auditTermConsistency,
	buildGlossary,
	type Completer,
	condenseCues,
	EMPTY_GLOSSARY,
	parseGlossaryResponse,
	parseNumberedLines,
	sampleCues,
	translateCues,
} from "../src/subtitle/translate.ts";
import type { Cue } from "../src/subtitle/types.ts";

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

// Fake completer that echoes the numbered source lines, applying `transform` to
// each line's text (and stripping any [≤N] budget marker), preserves count.
function numberedEcho(transform: (t: string) => string): Completer {
	return async (_sys, user) => {
		const out: string[] = [];
		for (const line of user.split("\n")) {
			const m = line.match(/^\s*(\d+)\)\s*(?:\[[^\]]*\]\s*)?(.*)$/);
			if (m && m[2]!.trim()) out.push(`${m[1]}) ${transform(m[2]!.trim())}`);
		}
		return out.join("\n");
	};
}
const cue = (i: number, a: number, b: number, text: string): Cue => ({ index: i, startMs: a, endMs: b, text });

async function main(): Promise<void> {
	// ── parseGlossaryResponse ────────────────────────────────────────────────
	const g1 = parseGlossaryResponse('{"names":["Neo"],"terms":{"matrix":"matris"},"address":"sen","style":"argo"}');
	check("parseGlossary reads all fields", g1?.names[0] === "Neo" && g1?.terms.matrix === "matris" && g1?.address === "sen");
	const g2 = parseGlossaryResponse('```json\n{"names":["Trinity"],"terms":{},"address":"","style":""}\n```');
	check("parseGlossary strips a markdown fence", g2?.names[0] === "Trinity");
	const g3 = parseGlossaryResponse('here you go: {"names":["A"]} thanks');
	check("parseGlossary finds JSON amid prose", g3?.names[0] === "A" && Object.keys(g3?.terms ?? {}).length === 0);
	check("parseGlossary returns null on garbage", parseGlossaryResponse("no json here") === null);
	check("parseGlossary coerces non-string term values", parseGlossaryResponse('{"terms":{"x":5}}')?.terms.x === "5");

	// ── sampleCues ───────────────────────────────────────────────────────────
	const many: Cue[] = Array.from({ length: 1000 }, (_, i) => cue(i + 1, i * 1000, i * 1000 + 900, `line ${i}`));
	check("sampleCues returns all when under cap", sampleCues(many.slice(0, 50)).length === 50);
	const sampled = sampleCues(many, 200);
	check("sampleCues caps the count", sampled.length === 200);
	check("sampleCues spans start to end", sampled[0]?.text === "line 0" && sampled[sampled.length - 1]!.text === "line 995");

	// ── parseNumberedLines ───────────────────────────────────────────────────
	check("parseNumbered reads N lines", JSON.stringify(parseNumberedLines("1) a\n2) b\n3) c", 3)) === JSON.stringify(["a", "b", "c"]));
	check("parseNumbered accepts . : separators", JSON.stringify(parseNumberedLines("1. a\n2: b", 2)) === JSON.stringify(["a", "b"]));
	check("parseNumbered strips an echoed [≤N] marker", parseNumberedLines("1) [≤30] hello", 1)?.[0] === "hello");
	check("parseNumbered null on wrong count", parseNumberedLines("1) a\n2) b", 3) === null);
	check("parseNumbered null on a missing index", parseNumberedLines("1) a\n3) c", 3) === null);
	check("parseNumbered ignores non-numbered noise", JSON.stringify(parseNumberedLines("Sure!\n1) a\n2) b", 2)) === JSON.stringify(["a", "b"]));

	// ── buildGlossary (fake completer) ───────────────────────────────────────
	{
		const comp: Completer = async () => '{"names":["Rick"],"terms":{"portal gun":"portal tabancası"},"address":"sen","style":"casual"}';
		const r = await buildGlossary(many.slice(0, 10), { targetLang: "Turkish", completer: comp });
		check("buildGlossary parses a good response", r.glossary.names[0] === "Rick" && r.warnings.length === 0);
	}
	{
		let calls = 0;
		const comp: Completer = async () => { calls++; return "not json at all"; };
		const r = await buildGlossary(many.slice(0, 10), { targetLang: "Turkish", completer: comp });
		check("buildGlossary retries then falls back to EMPTY + warning", calls === 2 && r.glossary === EMPTY_GLOSSARY && r.warnings.length === 1);
	}
	{
		// The system prompt must carry the glossary into the translate pass.
		let seenSystem = "";
		const comp: Completer = async (sys, user) => { seenSystem = sys; return numberedEchoBody(user); };
		await translateCues([cue(1, 0, 2000, "hello")], {
			targetLang: "Turkish",
			glossary: { names: ["Neo"], terms: { matrix: "matris" }, address: "siz", style: "" },
			completer: comp,
		});
		check("translate system prompt carries glossary names", seenSystem.includes("Do NOT translate these names: Neo"));
		check("translate system prompt carries fixed terms + address", seenSystem.includes('"matrix" -> "matris"') && seenSystem.includes('use "siz"'));
	}

	// ── translateCues: timings preserved, text replaced, chunking ────────────
	{
		const src = [cue(1, 0, 2000, "hello"), cue(2, 2000, 4000, "world"), cue(3, 4000, 6000, "again")];
		const r = await translateCues(src, { targetLang: "TR", glossary: EMPTY_GLOSSARY, completer: numberedEcho((t) => `TR:${t}`), chunkSize: 2 });
		check("translateCues translates every cue", r.cues.length === 3 && r.cues[0]?.text === "TR:hello" && r.cues[2]?.text === "TR:again");
		check("translateCues preserves timings exactly", r.cues[1]?.startMs === 2000 && r.cues[1]?.endMs === 4000);
	}
	{
		// Wrong line count on both attempts → throws (loud beats silently wrong).
		let threw = false;
		const bad: Completer = async () => "1) only-one-line";
		try { await translateCues([cue(1, 0, 1000, "a"), cue(2, 1000, 2000, "b")], { targetLang: "TR", glossary: EMPTY_GLOSSARY, completer: bad }); }
		catch { threw = true; }
		check("translateCues throws on persistent wrong line count", threw);
	}
	{
		// Wrong count on attempt 0, correct on attempt 1 → succeeds via retry.
		let n = 0;
		const flaky: Completer = async (_s, user) => { n++; return n === 1 ? "1) x" : numberedEchoBody(user); };
		const r = await translateCues([cue(1, 0, 1000, "a"), cue(2, 1000, 2000, "b")], { targetLang: "TR", glossary: EMPTY_GLOSSARY, completer: flaky });
		check("translateCues recovers on the retry", n === 2 && r.cues.length === 2 && r.cues[0]?.text === "a");
	}

	// ── condenseCues ─────────────────────────────────────────────────────────
	{
		// 1000ms cue → budget 17 chars. Over-budget text gets condensed.
		const over = cue(1, 0, 1000, "this line is definitely far too long to read in one second");
		const r = await condenseCues([over], "TR", numberedEcho(() => "short"), undefined);
		check("condenseCues shortens an over-budget cue", r.cues[0]?.text === "short");
	}
	{
		// A cue already within budget is left untouched (not even sent).
		const ok = cue(1, 0, 5000, "fine");
		let called = false;
		const comp: Completer = async () => { called = true; return "1) changed"; };
		const r = await condenseCues([ok], "TR", comp);
		check("condenseCues leaves in-budget cues untouched", r.cues[0]?.text === "fine" && !called);
	}

	// ── auditTermConsistency (pure) ──────────────────────────────────────────
	{
		const src = [cue(1, 0, 1000, "the matrix is real"), cue(2, 1000, 2000, "Neo wakes up")];
		const goodT = [cue(1, 0, 1000, "matris gerçek"), cue(2, 1000, 2000, "Neo uyanır")];
		const glo = { names: ["Neo"], terms: { matrix: "matris" }, address: "", style: "" };
		check("audit passes a consistent translation", auditTermConsistency(src, goodT, glo).length === 0);
		const driftT = [cue(1, 0, 1000, "the world is real"), cue(2, 1000, 2000, "he wakes up")];
		const v = auditTermConsistency(src, driftT, glo);
		check("audit flags a dropped term", v.some((x) => x.includes("Term drift")));
		check("audit flags a dropped name", v.some((x) => x.includes("Name dropped")));
		check("audit flags a cue-count mismatch", auditTermConsistency(src, [goodT[0]!], glo).some((x) => x.includes("mismatch")));
	}

	console.error(`\nsmoke-subtitle-translate: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

// Standalone version of numberedEcho's body for inline fakes (identity transform).
function numberedEchoBody(user: string): string {
	const out: string[] = [];
	for (const line of user.split("\n")) {
		const m = line.match(/^\s*(\d+)\)\s*(?:\[[^\]]*\]\s*)?(.*)$/);
		if (m && m[2]!.trim()) out.push(`${m[1]}) ${m[2]!.trim()}`);
	}
	return out.join("\n");
}

main();
