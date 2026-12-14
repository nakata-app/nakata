#!/usr/bin/env bun

// Smoke test: the /subtitle command (src/commands/builtin/subtitle.ts). Covers the
// PURE argument grammar (parseSubtitleArgs / resolveLanguage), that the command is
// registered, and that bad/empty args short-circuit to usage WITHOUT running the
// pipeline. The live pipeline run (real fetch + LLM translate) is intentionally not
// invoked here, it only happens when a user actually runs the command.

import {
	parseSubtitleArgs,
	resolveLanguage,
	subtitleCommand,
	USAGE,
} from "../src/commands/builtin/subtitle.ts";
import { buildCommandRegistry } from "../src/commands/index.ts";
import type { CommandContext } from "../src/commands/types.ts";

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

const ctx: CommandContext = {
	cwd: "/tmp/nowhere",
	sessionId: "s",
	sessionPath: "/tmp/s",
	model: "MiniMax-M2",
	settings: {},
	toolNames: [],
	commands: [],
};

async function main(): Promise<void> {
	// ── resolveLanguage ──────────────────────────────────────────────────────
	check("resolveLanguage: ISO code", resolveLanguage("tr")?.langCode === "tur");
	check("resolveLanguage: Turkish name, any case", resolveLanguage("Türkçe")?.langCode === "tur");
	check("resolveLanguage: English name uppercase", resolveLanguage("ENGLISH")?.langCode === "eng");
	check("resolveLanguage: Turkish-for-German", resolveLanguage("almanca")?.langCode === "ger");
	check("resolveLanguage: unknown → null", resolveLanguage("klingon") === null && resolveLanguage("") === null);

	// ── parseSubtitleArgs: happy paths ───────────────────────────────────────
	{
		const r = parseSubtitleArgs("https://youtu.be/abc");
		check("url-only defaults to Turkish + soft", r.ok && r.value.sources[0]?.value === "https://youtu.be/abc" && r.value.lang.targetLang === "Turkish" && r.value.embed === "soft");
		check("url is classified as a url source", r.ok && r.value.sources[0]?.kind === "url");
	}
	{
		const r = parseSubtitleArgs("en https://a.com/1 burn https://b.com/2");
		check("multiple urls + lang + embed, any order", r.ok && r.value.sources.length === 2 && r.value.lang.langCode === "eng" && r.value.embed === "burn");
	}
	{
		const r = parseSubtitleArgs("https://a.com yak");
		check("Turkish embed alias yak → burn", r.ok && r.value.embed === "burn");
		const r2 = parseSubtitleArgs("https://a.com yok");
		check("Turkish embed alias yok → none", r2.ok && r2.value.embed === "none");
	}
	{
		const r = parseSubtitleArgs("/Users/me/clip.mp4 en");
		check("absolute media path is a local source", r.ok && r.value.sources[0]?.kind === "local" && r.value.sources[0]?.value === "/Users/me/clip.mp4");
	}
	{
		const r = parseSubtitleArgs("./video.mkv");
		check("relative ./path is a local source", r.ok && r.value.sources[0]?.kind === "local");
		const r2 = parseSubtitleArgs("recording.wav");
		check("bare filename with media extension is local", r2.ok && r2.value.sources[0]?.kind === "local");
	}
	{
		const r = parseSubtitleArgs("https://a.com /tmp/b.mp4 de none");
		check("mixed url + local sources parse together", r.ok && r.value.sources.length === 2 && r.value.sources[0]?.kind === "url" && r.value.sources[1]?.kind === "local" && r.value.embed === "none");
	}

	// ── parseSubtitleArgs: error paths ───────────────────────────────────────
	{
		const r = parseSubtitleArgs("");
		check("empty input is an error with usage", !r.ok && r.error.includes("required") && r.error.includes("Usage:"));
	}
	{
		const r = parseSubtitleArgs("https://a.com klingon");
		check("unknown token errors instead of guessing", !r.ok && r.error.includes('"klingon"'));
	}
	{
		const r = parseSubtitleArgs("https://a.com en tr");
		check("two languages is an error", !r.ok && r.error.includes("More than one language"));
	}
	{
		const r = parseSubtitleArgs("https://a.com soft burn");
		check("two embed modes is an error", !r.ok && r.error.includes("More than one embed"));
	}
	check("USAGE lists the embed modes", USAGE.includes("soft") && USAGE.includes("burn") && USAGE.includes("none"));

	// ── registration ─────────────────────────────────────────────────────────
	const reg = buildCommandRegistry();
	check("subtitle command is registered", reg.has("subtitle"));
	check("registered as a local command", reg.get("subtitle")?.type === "local");

	// ── execute: error paths short-circuit WITHOUT running the pipeline ──────
	{
		const r = await subtitleCommand.execute({ args: [], raw: "/subtitle" }, ctx);
		check("execute with no args returns usage (isError, no job)", Boolean(r.isError) && r.content.includes("required"));
	}
	{
		const r = await subtitleCommand.execute({ args: ["klingon"], raw: "/subtitle klingon" }, ctx);
		check("execute with a bad token returns an error (no job)", Boolean(r.isError) && r.content.includes('"klingon"'));
	}

	console.error(`\nsmoke-subtitle-command: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
