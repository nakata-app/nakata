#!/usr/bin/env bun
// Smoke test for src/utils/intl.ts: the shared, lazily-cached Intl instances the
// codebase reuses (grapheme/word segmenters, RelativeTimeFormat, timezone, locale
// language). Pure (no network/model). 0 coverage before this. Pins the contracts:
// first/lastGrapheme return whole grapheme CLUSTERS (combining mark, skin-tone
// modifier, surrogate pair, CJK never split), empty string yields '', the lazy
// caches return the SAME instance on reuse, RelativeTimeFormat is keyed by
// style:numeric (same key same object, different key different object) and the
// numeric flag changes phrasing (always="1 day ago" vs auto="yesterday"), and the
// process-lifetime caches (timezone, locale language) are stable across calls.

import {
	firstGrapheme,
	getGraphemeSegmenter,
	getRelativeTimeFormat,
	getSystemLocaleLanguage,
	getTimeZone,
	getWordSegmenter,
	lastGrapheme,
} from "../src/utils/intl.ts";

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
	// ── firstGrapheme: whole first cluster, '' on empty ──────────────────────
	check("firstGrapheme('') is empty", firstGrapheme("") === "");
	check("firstGrapheme('a') is a", firstGrapheme("a") === "a");
	check("firstGrapheme('abc') is a", firstGrapheme("abc") === "a");
	check("firstGrapheme CJK is one wide char", firstGrapheme("世界") === "世");
	// astral / surrogate pair (U+1D54F) is ONE grapheme, must not split mid-pair
	check("firstGrapheme keeps a surrogate pair whole", firstGrapheme("𝕏y") === "𝕏");
	// base + combining mark (e + U+0301) is ONE cluster, must stay together
	check("firstGrapheme keeps base+combining together", firstGrapheme("éx") === "é");
	// emoji base + skin-tone modifier (U+1F44D U+1F3FD) is ONE cluster
	check("firstGrapheme keeps emoji+skin-tone together", firstGrapheme("👍🏽abc") === "👍🏽");

	// ── lastGrapheme: whole last cluster, '' on empty ────────────────────────
	check("lastGrapheme('') is empty", lastGrapheme("") === "");
	check("lastGrapheme('a') is a", lastGrapheme("a") === "a");
	check("lastGrapheme('abc') is c", lastGrapheme("abc") === "c");
	check("lastGrapheme CJK is last wide char", lastGrapheme("世界") === "界");
	check("lastGrapheme keeps a trailing surrogate pair whole", lastGrapheme("y𝕏") === "𝕏");
	check("lastGrapheme keeps trailing base+combining together", lastGrapheme("xé") === "é");
	check("lastGrapheme keeps a trailing emoji+skin-tone together", lastGrapheme("abc👍🏽") === "👍🏽");

	// a single-cluster string: first and last agree (no double-count of the pair)
	check("single cluster: first === last", firstGrapheme("👍🏽") === lastGrapheme("👍🏽"));

	// ── getGraphemeSegmenter: lazy + memoized + correct granularity ───────────
	const g1 = getGraphemeSegmenter();
	check("grapheme segmenter is memoized (same instance)", g1 === getGraphemeSegmenter());
	check("grapheme segmenter granularity is grapheme", g1.resolvedOptions().granularity === "grapheme");

	// ── getWordSegmenter: lazy + memoized + word granularity ──────────────────
	const w1 = getWordSegmenter();
	check("word segmenter is memoized (same instance)", w1 === getWordSegmenter());
	check("word segmenter granularity is word", w1.resolvedOptions().granularity === "word");
	// first word-like segment of "hello world" is "hello"
	let firstWord = "";
	for (const seg of w1.segment("hello world")) {
		if (seg.isWordLike) {
			firstWord = seg.segment;
			break;
		}
	}
	check("word segmenter finds the first word 'hello'", firstWord === "hello");

	// ── getRelativeTimeFormat: keyed by style:numeric, numeric changes phrasing ─
	const rtfAuto = getRelativeTimeFormat("long", "auto");
	check("RTF same key returns same instance", rtfAuto === getRelativeTimeFormat("long", "auto"));
	check("RTF different style is a different instance", rtfAuto !== getRelativeTimeFormat("short", "auto"));
	check("RTF different numeric is a different instance", rtfAuto !== getRelativeTimeFormat("long", "always"));
	check("RTF auto phrases -1 day as 'yesterday'", rtfAuto.format(-1, "day") === "yesterday");
	check("RTF always phrases -1 day as '1 day ago'", getRelativeTimeFormat("long", "always").format(-1, "day") === "1 day ago");
	check("RTF resolvedOptions reflect the key", (() => { const o = rtfAuto.resolvedOptions(); return o.style === "long" && o.numeric === "auto"; })());

	// ── getTimeZone: non-empty string, process-lifetime stable ────────────────
	const tz = getTimeZone();
	check("timezone is a non-empty string", typeof tz === "string" && tz.length > 0);
	check("timezone is memoized (stable across calls)", getTimeZone() === tz);

	// ── getSystemLocaleLanguage: string|undefined, stable across calls ────────
	const lang = getSystemLocaleLanguage();
	check("system locale language is string or undefined", lang === undefined || typeof lang === "string");
	check("system locale language is stable across calls", getSystemLocaleLanguage() === lang);

	console.error(`\nsmoke-intl: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
