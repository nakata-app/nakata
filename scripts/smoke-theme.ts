#!/usr/bin/env bun
// Smoke test for the TUI theme module (src/tui2/shared/theme.ts). Pure + filesystem
// persistence; no provider/network. Persistence is exercised against a TEMP home
// so the real ~/.svelka/theme is never touched. Covers the 4 product profiles,
// themes, field completeness, white prompt/user text, colorToAnsi, getTheme
// fallback to graphite, and load/save round-trips.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	colorToAnsi,
	diffAddBg,
	diffRemoveBg,
	getTheme,
	loadThemeName,
	saveThemeName,
	type Theme,
	themeNames,
} from "../src/tui2/shared/theme.ts";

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

const COLOR_FIELDS: (keyof Theme)[] = [
	"header", "user", "userBg", "diffBg", "assistant", "thinking", "toolRunning",
	"toolOk", "toolError", "system", "permission", "question", "prompt",
];
const COLOR_RE = /^(rgb\(\d{1,3},\s*\d{1,3},\s*\d{1,3}\)|ansi:[a-zA-Z]+)$/;

function rgb(c: string): [number, number, number] | null {
	const m = c.match(/^rgb\((\d{1,3}),\s*(\d{1,3}),\s*(\d{1,3})\)$/);
	return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function main(): void {
	// ── built-in set ─────────────────────────────────────────────────────────
	const names = themeNames();
	// Mineral family (4 restrained profiles) + vivid family (5 single-hue palettes).
	const expected = [
		"graphite", "amethyst", "cobalt", "amber",
		"phosphor", "synthwave", "abyss", "ember", "sakura",
		"svelka",
		"cyan-lab",
		"sailor",
		"slate",
		"loom",
		"lava",
		"onyx",
		"forging",
		"waving",
		"obsidian",
		"mint",
		"eva",
		"eva-v2",
		"pikachu",
		"aurora",
		"aurora-v2",
		"ledger",
		"ledger-emerald",
		"zen",
		"studio",
		"titanium",
		"monolith",
		"signature",
		"ozgun",
		"zenith",
		"magi",
		"terminal",
		"eva-op",
		"light",
	];
	check("themeNames() exposes every built-in theme", JSON.stringify(names.slice().sort()) === JSON.stringify(expected.slice().sort()));
	check("themeNames() excludes _-prefixed internals", names.every((n) => !n.startsWith("_")));
	check("graphite theme uses a warm-gold brand header", getTheme("graphite").header === "rgb(230,180,90)");
	check("graphite theme uses a restrained green diff background", getTheme("graphite").diffBg === "rgb(20,45,34)");

	// ── every theme is complete + well-formed ─────────────────────────────────
	// The mineral themes preserve white user and prompt text.
	const WHITE_REQUIRED = ["graphite", "cobalt", "amethyst", "amber"];
	// The 4 mineral themes each own a presentation profile (presentation === name).
	// Vivid themes reuse one of those 4 layout profiles, so their presentation is a
	// valid profile but need not equal their key.
	const PROFILES = ["graphite", "cobalt", "amethyst", "amber", "eva", "sailor", "pikachu", "opencode", "ledger", "zen", "studio"];
	const MINERAL = ["graphite", "cobalt", "amethyst", "amber"];
	for (const n of names) {
		const t = getTheme(n);
		check(`${n}: name matches key`, t.name === n);
		check(
			`${n}: presentation is a valid profile`,
			PROFILES.includes(t.presentation) &&
				(!MINERAL.includes(n) || t.presentation === n),
		);
		check(`${n}: all 12 colour fields present + valid format`, COLOR_FIELDS.every((f) => typeof t[f] === "string" && COLOR_RE.test(t[f] as string)));
		check(`${n}: all markdown colour fields present + valid`, Object.values(t.markdown).every((color) => COLOR_RE.test(color)));
		if (WHITE_REQUIRED.includes(n)) {
			check(`${n}: user and prompt text stay white`, t.user === "rgb(255,255,255)" && t.prompt === "rgb(255,255,255)");
		}
	}


	{
		const { name, presentation, ...amethystColors } = getTheme("amethyst");
		const { name: auroraName, presentation: auroraPresentation, ...auroraColors } = getTheme("aurora");
		check("amethyst retains its identity and layout", name === "amethyst" && presentation === "amethyst");
		check("aurora retains its identity and layout", auroraName === "aurora" && auroraPresentation === "graphite");
		check("amethyst and aurora keep distinct palettes",
			JSON.stringify(amethystColors) !== JSON.stringify(auroraColors));
	}

	// ── getTheme fallbacks (default → ledger) ────────────────────────────────────
	check("getTheme('default') → ledger", getTheme("default").name === "ledger");
	check("getTheme(undefined) → ledger", getTheme(undefined).name === "ledger");
	check("getTheme('nope') → ledger (fallback)", getTheme("nonexistent-xyz").name === "ledger");

	// ── legacy alias: a renamed theme survives the rename, not reset to default ─
	// The five-palette redesign renamed "dark-contrast" → "contrast"; a saved
	// preference must follow the rename instead of silently dropping to midnight.
	check("getTheme('dark-contrast') → cobalt (legacy alias)", getTheme("dark-contrast").name === "cobalt");
	check("legacy alias default maps to ledger", getTheme("default").name === "ledger");
	check("legacy alias midnight maps to graphite", getTheme("midnight").name === "graphite");
	check("legacy alias contrast maps to cobalt", getTheme("contrast").name === "cobalt");
	check("legacy alias dark-contrast maps to cobalt", getTheme("dark-contrast").name === "cobalt");
	check("short cyan alias maps to cyan-lab", getTheme("cyan").name === "cyan-lab");
	check("cyan-lab uses the approved cyan accent", getTheme("cyan-lab").header === "rgb(72,229,210)");
	check(
		"slate is a graphite-presentation mineral grey",
		getTheme("slate").name === "slate" && getTheme("slate").presentation === "graphite",
	);
	// Sampled from real night TUI: near-black obsidian + mint-teal pulse.
	check("slate paints a full canvas screenBg", getTheme("slate").screenBg === "rgb(16,16,16)");
	check(
		"slate toolRunning is lilac purple",
		getTheme("slate").toolRunning === "rgb(198,146,184)",
	);
	{
		const g = rgb(getTheme("slate").toolRunning);
		check(
			"slate toolRunning clears charcoal (bright red and blue channels)",
			!!g && g[0] >= 150 && g[2] >= 150,
		);
	}
	check(
		"cyan-lab does not force a screenBg (terminal shows through)",
		getTheme("cyan-lab").screenBg === undefined,
	);
	// Per-line diff band tints: themes without overrides take the shared
	// fallbacks; onyx keeps its colour-blind-safe blue add band.
	check(
		"slate diff bands use the shared fallbacks",
		diffAddBg(getTheme("slate")) === "rgb(16,40,26)" &&
			diffRemoveBg(getTheme("slate")) === "rgb(58,24,26)",
	);
	check(
		"onyx overrides the add band with a blue tint",
		getTheme("onyx").diffAddBg === "rgb(14,30,44)" &&
			diffAddBg(getTheme("onyx")) === "rgb(14,30,44)" &&
			diffRemoveBg(getTheme("onyx")) === "rgb(52,24,24)",
	);
	check("graphite does not force a screenBg", getTheme("graphite").screenBg === undefined);
	// Loom: Svelka-original indigo workshop + thread-gold live accent.
	check(
		"loom is graphite-presentation with full indigo screenBg",
		getTheme("loom").name === "loom" &&
			getTheme("loom").presentation === "graphite" &&
			getTheme("loom").screenBg === "rgb(12,14,26)",
	);
	check(
		"loom toolRunning is thread gold",
		getTheme("loom").toolRunning === "rgb(232,188,96)",
	);
	{
		const g = rgb(getTheme("loom").toolRunning);
		const bg = rgb(getTheme("loom").screenBg ?? "");
		check(
			"loom gold clears indigo canvas (warm R>B, not cool green)",
			!!g && !!bg && g[0] >= 200 && g[0] > g[2] && g[1] >= 160,
		);
		check(
			"loom canvas is deep indigo (B > R, low luminance)",
			!!bg && bg[2] > bg[0] && bg[0] + bg[1] + bg[2] < 80,
		);
	}
	check(
		"loom and slate screenBg differ (no palette clone)",
		getTheme("loom").screenBg !== getTheme("slate").screenBg,
	);
	check(
		"loom and svelka toolRunning differ (not lime clone)",
		getTheme("loom").toolRunning !== getTheme("svelka").toolRunning,
	);
	// Pre-mineral-family, rival-CLI-styled names (HANDOFF.md 2026-07-02): a
	// saved preference under one of these must migrate, not reset to default.
	// Legacy palette names resolve to aurora and mint without appearing in the picker.
	check(
		"rival-styled legacy names migrate into the mineral family",
		["cobalt", "amethyst"].every(
			(m, i) => getTheme(["copilot", "kode"][i]).name === m,
		),
	);
	check(
		"saved 'claude' resolves to the real claude theme",
		getTheme("claude").name === "mint",
	);
	{
		const home = mkdtempSync(join(tmpdir(), "svk-theme-home-"));
		check("missing saved theme falls back to ledger", loadThemeName(home) === "ledger");
		check("unknown theme name is rejected by saveThemeName", !saveThemeName("nonexistent-theme", home));
		check("aurora resolves to its own built-in theme", getTheme("aurora").name === "aurora");
		check("legacy codex alias resolves to aurora", getTheme("codex").name === "aurora");
		check("legacy codex alias stays hidden in the picker", !themeNames().includes("codex"));
		check("legacy theme preference can be saved", saveThemeName("codex", home));
		check("saved legacy preference loads as aurora", loadThemeName(home) === "aurora");
		const legacyHome = mkdtempSync(join(tmpdir(), "svk-theme-legacy-home-"));
		mkdirSync(join(legacyHome, ".svelka"), { recursive: true });
		writeFileSync(join(legacyHome, ".svelka", "theme"), "codex");
		check("existing legacy preference migrates to aurora", loadThemeName(legacyHome) === "aurora");
		rmSync(legacyHome, { recursive: true, force: true });
		const legacyContrastHome = mkdtempSync(join(tmpdir(), "svk-theme-legacy-contrast-home-"));
		mkdirSync(join(legacyContrastHome, ".svelka"), { recursive: true });
		writeFileSync(join(legacyContrastHome, ".svelka", "theme"), "dark-contrast");
		check("loadThemeName() maps a saved legacy 'dark-contrast' to 'cobalt'", loadThemeName(legacyContrastHome) === "cobalt");
		rmSync(legacyContrastHome, { recursive: true, force: true });
		rmSync(home, { recursive: true, force: true });
	}

	// ── tool status colours must stay distinguishable in every theme ──────────
	// The old daltonized colour-blind variants were retired in the 11-theme
	// redesign; the invariant that survives is the real one: a theme's success
	// and error colours must never collide (else ok/error tool results look the
	// same). contrast is the high-contrast theme, so its toolOk must be a
	// bright rgb.
	for (const n of names) {
		const ok = getTheme(n).toolOk;
		const err = getTheme(n).toolError;
		check(`${n}: toolOk != toolError (distinguishable)`, ok !== err);
	}
	{
		const hc = rgb(getTheme("cobalt").toolOk);
		check("cobalt toolOk is a bright rgb", !!hc && hc[0] + hc[1] + hc[2] >= 300);
	}

	// ── colorToAnsi ───────────────────────────────────────────────────────────
	check("colorToAnsi rgb → truecolor fg", colorToAnsi("rgb(10,20,30)") === "\x1b[38;2;10;20;30m");
	check("colorToAnsi rgb bg=true → truecolor bg", colorToAnsi("rgb(10,20,30)", true) === "\x1b[48;2;10;20;30m");
	check("colorToAnsi ansi:red → 31", colorToAnsi("ansi:red") === "\x1b[31m");
	check("colorToAnsi ansi:red bg=true → 41", colorToAnsi("ansi:red", true) === "\x1b[41m");
	check("colorToAnsi ansi:blueBright → 94", colorToAnsi("ansi:blueBright") === "\x1b[94m");
	check("default foreground follows terminal palette", colorToAnsi("ansi:default") === "\x1b[39m");
	check("default background follows terminal palette", colorToAnsi("ansi:default", true) === "\x1b[49m");
	check("dim metadata uses terminal intensity", colorToAnsi("ansi:dim") === "\x1b[2m");
	check("colorToAnsi unknown → empty string (safe append)", colorToAnsi("not-a-color") === "");
	// "ansi:" matches the /^ansi:(.+)$/ regex (m is non-null), but the name is not in
	// ansi16, so the `&& ansi16[m[1]] !== undefined` second operand is false. Distinct
	// from "not-a-color" (m is null): the regex matches, the lookup misses. Both → "".
	check("colorToAnsi ansi: + unknown name → empty (regex matches, lookup misses)", colorToAnsi("ansi:chartreuse") === "");

	// ── persistence round-trip (TEMP home, real ~/.svelka untouched) ──────────
	const home = mkdtempSync(join(tmpdir(), "svelka-theme-"));
	try {
		check("loadThemeName(temp, unset) = ledger", loadThemeName(home) === "ledger");
		check("saveThemeName(cobalt, temp) ok", saveThemeName("cobalt", home) === true);
		check("loadThemeName(temp) = cobalt after save", loadThemeName(home) === "cobalt");
		check("saveThemeName(amber, temp) ok", saveThemeName("amber", home) === true);
		check("loadThemeName(temp) = amber after save", loadThemeName(home) === "amber");
		check("saveThemeName(cyan-lab, temp) ok", saveThemeName("cyan-lab", home) === true);
		check("loadThemeName(temp) = cyan-lab after save", loadThemeName(home) === "cyan-lab");
		check("saveThemeName(default, temp) ok", saveThemeName("default", home) === true);
		check("default persists as ledger", loadThemeName(home) === "ledger");
		check("saveThemeName(cyan-lab again, temp) ok", saveThemeName("cyan-lab", home) === true);
		check("saveThemeName(bogus, temp) = false", saveThemeName("bogus", home) === false);
		check("bogus save did not overwrite", loadThemeName(home) === "cyan-lab");
	} finally {
		rmSync(home, { recursive: true, force: true });
	}

	// ── corrupted / hand-edited theme file: untrusted file content ────────────
	// A file can hold a garbage name (typo, old removed theme, manual edit). The
	// `THEMES[name] ? name : "dark"` false arm must fall back, not return garbage.
	{
		const home = mkdtempSync(join(tmpdir(), "svelka-theme-bad-"));
		try {
			const p = join(home, ".svelka", "theme");
			mkdirSync(dirname(p), { recursive: true });
			writeFileSync(p, "garbage-removed-theme\n");
			check("loadThemeName(file holds unknown name) → ledger (fallback)", loadThemeName(home) === "ledger");
			// A hand-edited file keeps a trailing newline / stray spaces; .trim() must
			// still resolve a valid name (saveThemeName writes no whitespace, so this
			// trim arm is only reached by an externally-edited file).
			writeFileSync(p, "  amber  \n");
			check("loadThemeName(valid name w/ surrounding whitespace) → amber (trimmed)", loadThemeName(home) === "amber");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	}

	// ── load IO failure: theme path is a directory → readFileSync throws ──────
	// existsSync is true (a dir exists), so the !existsSync guard passes; readFileSync
	// then throws EISDIR and the catch must yield "dark", not propagate.
	{
		const home = mkdtempSync(join(tmpdir(), "svelka-theme-dir-"));
		try {
			mkdirSync(join(home, ".svelka", "theme"), { recursive: true });
			check("loadThemeName(theme path is a dir) → ledger (catch)", loadThemeName(home) === "ledger");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	}

	// ── save IO failure: canonical .nakata is a regular file ─────────────────
	// New theme preferences persist in canonical ~/.nakata. If that path is a
	// regular file, private-state IO must fail closed instead of writing through it.
	{
		const home = mkdtempSync(join(tmpdir(), "svelka-theme-iofail-"));
		try {
			writeFileSync(join(home, ".nakata"), "i am a file, not a dir");
			check("saveThemeName(valid name, .nakata is a file) → false (catch)", saveThemeName("cobalt", home) === false);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	}

	console.error(`\nsmoke-theme: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
