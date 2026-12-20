// TUI colour themes. Nakata's mineral family (graphite/cobalt/amethyst/amber):
// four restrained palettes, each named for the stone whose light it carries.
// Plus a vivid family (phosphor/synthwave/abyss/ember/sakura): five bolder,
// single-hue palettes. Every theme keeps the dark ground + white prompt contract;
// onyx adds a colour-blind-safe accent set on that same dark ground.

import { homedir } from "node:os";
import { readPrivateUtf8, writePrivateUtf8 } from "./private-state.ts";

export interface Theme {
	name: string;
	/** Layout/rendering profile. Palettes default to Nakata's existing flow. */
	presentation: "graphite" | "cobalt" | "amethyst" | "amber" | "eva" | "sailor" | "pikachu" | "ledger" | "zen" | "studio";
	header: string;
	user: string;
	/** Full-width background band behind the user's own message line. */
	userBg: string;
	/**
	 * Full-width background band behind the assistant's (model's) output lines.
	 * Optional: falls back to userBg when unset, so legacy themes keep working.
	 * Painted separately so the two sides of the conversation read as distinct.
	 */
	assistantBg?: string;
	/** Legacy single diff background; superseded by diffAddBg/diffRemoveBg. */
	diffBg: string;
	/** Per-line bg tint behind ADDED diff lines. Optional; diffAddBg() falls back. */
	diffAddBg?: string;
	/** Per-line bg tint behind REMOVED diff lines. Optional; diffRemoveBg() falls back. */
	diffRemoveBg?: string;
	/** Foreground for ADDED (+) diff lines. Optional; diffAddFg() falls back. */
	diffAddFg?: string;
	assistant: string;
	thinking: string;
	toolRunning: string;
	toolOk: string;
	toolError: string;
	/** Tool name accent in the transcript action line (Bash, Read, Grep...). */
	toolName?: string;
	/** The tool VERB tone ("Run"/"List"/"Search") in the transcript action line.
	 *  Painted in the plain TEXT colour (#d4d4d4), not bold, not accent.
	 *  Falls back to `assistant`. */
	toolTitle?: string;
	/** The tool TARGET (path / pattern) accent. Paths render in the teal accent
	 *  (#8abeb7), not muted gray. Optional; renderers fall back to
	 *  `question`/`system` when unset. */
	toolTarget?: string;
	/** Muted metadata after the target ("in path", counts, limits) — tool output
	 *  gray. Falls back to `system`. */
	toolMeta?: string;
	/** Warning accent for a read line-range (":10-20"). Falls back to
	 *  `permission`. */
	toolRange?: string;
	/** Diff CONTEXT line colour (unchanged lines in an expanded diff) —
	 *  toolDiffContext gray. Falls back to `system`. */
	toolDiffContext?: string;
	/** Expanded-diff ADDED/REMOVED foreground (toolDiffAdded green #71d69a /
	 *  toolDiffRemoved white #ffffff). Studio ile ayni token, kirmizi beyaz oldu. Distinct
	 *  from the +/-per-line BAND tints used elsewhere. Fall back to
	 *  diffAddFg()/toolError. */
	toolDiffAdded?: string;
	toolDiffRemoved?: string;
	/** Fenced-code syntax highlighting tones (flat string tokens, mapped from
	 *  highlight.js scopes — dark.json syntax* palette). All optional; when unset
	 *  the code renders in the markdown code colour (no highlighting), so other
	 *  palettes stay safe. Kept as top-level string tokens so existing Theme-value
	 *  consumers (e.g. git-shared) keep treating every value as a colour string. */
	syntaxKeyword?: string;
	syntaxType?: string;
	syntaxNumber?: string;
	syntaxString?: string;
	syntaxComment?: string;
	syntaxFunction?: string;
	syntaxVariable?: string;
	syntaxOperator?: string;
	syntaxPunctuation?: string;
	/** Per-state tool-box background tints (pending / success / error). Optional;
	 *  only painted when the theme opts in, so the marker-only palettes keep their
	 *  look. Distinct from Band backgrounds. */
	toolPendingBg?: string;
	toolSuccessBg?: string;
	toolErrorBg?: string;
	system: string;
	permission: string;
	question: string;
	/** Model-authored progress/narration between tool actions. Falls back to assistant. */
	activityNarration?: string;
	prompt: string;
	/**
	 * Colour for the goal indicator badge/condition text in the chrome line.
	 * Falls back to `header` when unset.
	 */
	goal?: string;
	/**
	 * Optional full-canvas background for the root TUI box. When set, the whole
	 * session paints this colour (alt-screen fills the viewport). Other themes
	 * leave it undefined so the terminal profile shows through unchanged.
	 */
	screenBg?: string;
	/** Recessed top workspace header bar background (013 Precision Ledger). */
	headerBg?: string;
	/** Recessed bottom status bar background. */
	footerBg?: string;
	/** Elevated band background used by composer / active surfaces. */
	surfaceBg?: string;
	/** Recessed background used by tool / bash / diff blocks. */
	recessedBg?: string;
	/** Subtle 1px horizontal divider tone. */
	hairline?: string;
	/** Left signal rail accent colour for user/band headers. */
	userRail?: string;
	/** Status bar segment pill background. */
	pillBg?: string;
	/** Muted right-hand composer / header hint colour. */
	composerHint?: string;
	markdown: {
		heading: string;
		inlineCode: string;
		/** Secondary semantic inline-code accent; muted amber. */
		code: string;
		codeBg: string;
		quote: string;
		listMarker: string;
		link: string;
		border: string;
	};
}

const WHITE = "rgb(255,255,255)";

const THEMES: Record<string, Theme> = {
	graphite: {
		name: "graphite",
		presentation: "graphite",
		// Studio-CLI palette: a warm-gold brand accent on a calm dark ground, with
		// clearly separated semantic tones (blue live / green ok / red error / teal
		// targets) so the flow reads multi-colour, never one flat tone.
		header: "rgb(230,180,90)", // warm gold brand accent (was flat near-white)
		user: WHITE,
		userBg: "rgb(30,30,30)",
		assistantBg: "rgb(20,20,20)",
		diffBg: "rgb(20,45,34)",
		assistant: "rgb(255,255,255)", // pure white body text (ansi:whiteBright varies per terminal)
		thinking: "rgb(180,180,180)",
		toolRunning: "rgb(97,175,239)", // live blue — an active call, distinct from done
		toolOk: "rgb(152,195,121)", // success green — finished ✓ reads instantly
		toolError: "rgb(224,92,92)",
		toolName: "rgb(230,180,90)", // warm gold — tool action names pop (was dull ansi yellow)
		// Semantic tool tokens (dark palette).
		toolTitle: "rgb(212,212,212)", // text #d4d4d4 — verb tone
		toolTarget: "rgb(130,200,190)", // teal — paths/patterns, a touch more vivid
		toolDiffContext: "rgb(170,170,170)", // toolDiffContext #808080
		toolDiffAdded: "rgb(113,214,154)", // #b5bd68 olive-green
		toolDiffRemoved: "rgb(255,255,255)", // #cc6666 soft red
		// highlight.js scope tones (dark.json syntax*).
		syntaxKeyword: "rgb(86,156,214)", // #569CD6
		syntaxType: "rgb(78,201,176)", // #4EC9B0
		syntaxNumber: "rgb(181,206,168)", // #B5CEA8
		syntaxString: "rgb(206,145,120)", // #CE9178
		syntaxComment: "rgb(106,153,85)", // #6A9955
		syntaxFunction: "rgb(220,220,170)", // #DCDCAA
		syntaxVariable: "rgb(156,220,254)", // #9CDCFE
		syntaxOperator: "rgb(212,212,212)", // #D4D4D4
		syntaxPunctuation: "rgb(212,212,212)", // #D4D4D4
		toolMeta: "rgb(170,170,170)", // toolOutput #808080 — metadata
		toolRange: "rgb(255,255,0)", // warning #ffff00 — read line range
		toolPendingBg: "rgb(40,40,50)", // #282832
		toolSuccessBg: "rgb(40,50,40)", // #283228
		toolErrorBg: "rgb(60,40,40)", // #3c2828
		system: "rgb(170,170,170)",
		permission: "rgb(230,180,90)", // warm gold, matches brand accent
		question: "rgb(97,175,239)", // clear blue (was dull ansi cyan)
		prompt: WHITE,
		markdown: {
			// Bold/heading get a warm accent (not plain bright-white) so **emphasis**
			// and section titles actually stand OUT from the white body text — before
			// this, bold only added weight, never colour, so replies read as one flat
			// tone. Matches the Studio-CLI look where emphasis is coloured.
			heading: "rgb(230,180,90)", // warm gold — bold section titles carry the brand accent
			inlineCode: "rgb(191,120,246)", // violet (was vivid cyan)
			code: "rgb(206,206,206)",
			codeBg: "rgb(30,30,30)",
			quote: "rgb(160,160,160)",
			listMarker: "ansi:blueBright",
			link: "rgb(191,120,246)", // violet (was ansi cyan)
			border: "rgb(120,120,120)",
		},
	},
	cobalt: {
		name: "cobalt",
		presentation: "cobalt",
		toolName: "rgb(255,153,0)", // NERV turuncu #FF9900
		toolTitle: "rgb(232,232,232)",
		toolTarget: "rgb(0,255,255)", // cyan #00FFFF
		toolMeta: "rgb(150,150,150)",
		toolRange: "rgb(255,153,0)", // NERV turuncu
		toolDiffContext: "rgb(120,120,120)",
		toolDiffAdded: "rgb(0,255,102)", // neon yeşil #00FF66
		toolDiffRemoved: "rgb(255,0,51)", // alert kırmızı #FF0033
		syntaxKeyword: "rgb(255,153,0)", // NERV turuncu
		syntaxType: "rgb(0,255,255)", // cyan
		syntaxNumber: "rgb(255,200,100)",
		syntaxString: "rgb(0,255,102)", // neon yeşil
		syntaxComment: "rgb(120,120,120)",
		syntaxFunction: "rgb(255,180,80)",
		syntaxVariable: "rgb(232,232,232)",
		syntaxOperator: "rgb(200,200,200)",
		syntaxPunctuation: "rgb(150,150,150)",
		toolPendingBg: "rgb(40,28,16)", // loş turuncu zemin
		toolSuccessBg: "rgb(16,40,28)", // loş yeşil zemin
		toolErrorBg: "rgb(50,16,16)", // loş kırmızı zemin
		header: "rgb(255,153,0)", // NERV turuncu
		user: WHITE,
		userBg: "rgb(28,28,28)",
		assistantBg: "rgb(18,18,18)",
		diffBg: "rgb(16,40,28)",
		assistant: "rgb(240,240,240)",
		thinking: "rgb(150,150,150)",
		toolRunning: "rgb(255,153,0)", // NERV turuncu pulse
		toolOk: "rgb(0,255,102)", // neon yeşil
		toolError: "rgb(255,0,51)", // alert kırmızı
		system: "rgb(150,150,150)",
		permission: "rgb(255,153,0)", // NERV turuncu
		question: "rgb(0,255,255)", // cyan
		prompt: WHITE,
		screenBg: "rgb(0,0,0)", // saf siyah zemin
		markdown: {
			heading: "rgb(255,153,0)", // NERV turuncu başlıklar
			inlineCode: "rgb(0,255,255)", // cyan
			code: "rgb(200,200,200)",
			codeBg: "rgb(14,14,14)",
			quote: "rgb(150,150,150)",
			listMarker: "rgb(255,153,0)", // NERV turuncu
			link: "rgb(0,255,255)", // cyan
			border: "rgb(50,50,50)",
		},
	},
	amethyst: {
		name: "amethyst",
		presentation: "amethyst",
		// Minimal-CLI palette: a single cyan accent on the terminal's own dark
		// ground, semantic status tones straight from the terminal palette
		// (green ok / red error / yellow attention) and neutral greys elsewhere —
		// the flow reads one calm accent, never multi-colour.
		header: "ansi:cyan", // single cyan accent — the only branded tone
		user: WHITE,
		userBg: "rgb(42,42,42)", // white ~12% blended over a #1e1e1e ground
		assistantBg: "rgb(20,20,20)",
		diffBg: "rgb(18,32,42)",
		diffAddBg: "rgb(33,58,43)",
		diffAddFg: "ansi:green",
		diffRemoveBg: "rgb(74,34,29)",
		assistant: "rgb(255,255,255)",
		thinking: "rgb(140,140,140)", // dim grey — reasoning stays quiet
		toolRunning: "ansi:cyan", // accent cyan — an active call
		toolOk: "ansi:green", // terminal-palette success
		toolError: "ansi:red", // terminal-palette failure
		toolName: "ansi:cyan", // cyan accent — tool action names pop
		// Semantic tool tokens: neutral greys, accent only where selection matters.
		toolTitle: "rgb(212,212,212)",
		toolTarget: "rgb(156,220,254)", // light blue-grey — paths/patterns read as info, not accent
		toolDiffContext: "rgb(139,139,148)",
		toolDiffAdded: "ansi:green",
		toolDiffRemoved: "ansi:red",
		// Muted syntax tones: code is content, not decoration; one hue shift only.
		syntaxKeyword: "rgb(86,156,214)",
		syntaxType: "rgb(78,201,176)",
		syntaxNumber: "rgb(181,206,168)",
		syntaxString: "rgb(206,145,120)",
		syntaxComment: "rgb(106,153,85)",
		syntaxFunction: "rgb(220,220,170)",
		syntaxVariable: "rgb(156,220,254)",
		syntaxOperator: "rgb(212,212,212)",
		syntaxPunctuation: "rgb(212,212,212)",
		toolMeta: "rgb(128,128,128)", // dim grey — metadata
		toolRange: "rgb(139,139,148)", // neutral grey — diff headers stay quiet
		toolPendingBg: "rgb(40,40,40)",
		toolSuccessBg: "rgb(40,50,40)",
		toolErrorBg: "rgb(60,40,40)",
		system: "rgb(128,128,128)",
		permission: "ansi:cyan", // accent cyan, matches brand accent
		question: "ansi:cyan", // accent cyan
		prompt: WHITE,
		markdown: {
			heading: "rgb(255,255,255)", // plain bold white — no coloured headings
			inlineCode: "ansi:cyan", // accent cyan
			code: "rgb(206,206,206)",
			codeBg: "rgb(30,30,30)",
			quote: "ansi:green",
			listMarker: "rgb(212,212,212)", // neutral
			link: "ansi:cyan", // accent cyan
			border: "rgb(100,100,100)",
		},
	},
	amber: {
		name: "amber",
		presentation: "amber",
		toolName: "rgb(224,164,82)",
		toolTitle: "rgb(216,207,194)",
		toolTarget: "rgb(138,186,232)",
		toolMeta: "rgb(146,134,118)",
		toolRange: "rgb(255,215,120)",
		toolDiffContext: "rgb(136,124,108)",
		toolDiffAdded: "rgb(113,214,154)",
		toolDiffRemoved: "rgb(255,255,255)",
		syntaxKeyword: "rgb(224,164,82)",
		syntaxType: "rgb(196,172,132)",
		syntaxNumber: "rgb(236,190,110)",
		syntaxString: "rgb(186,204,146)",
		syntaxComment: "rgb(146,134,118)",
		syntaxFunction: "rgb(238,208,148)",
		syntaxVariable: "rgb(216,207,194)",
		syntaxOperator: "rgb(200,184,160)",
		syntaxPunctuation: "rgb(176,162,142)",
		toolPendingBg: "rgb(48,40,30)",
		toolSuccessBg: "rgb(38,46,32)",
		toolErrorBg: "rgb(62,36,28)",
		header: "rgb(224,164,82)",
		user: WHITE,
		userBg: "rgb(43,36,26)",
		assistantBg: "rgb(33,27,18)",
		diffBg: "rgb(13,54,42)",
		assistant: "rgb(236,230,218)",
		thinking: "rgb(152,140,122)",
		toolRunning: "rgb(224,164,82)",
		toolOk: "rgb(133,178,120)",
		toolError: "rgb(226,104,88)",
		system: "rgb(146,134,118)",
		permission: "rgb(236,190,110)",
		question: "rgb(196,172,132)",
		prompt: WHITE,
		markdown: {
			heading: "rgb(224,164,82)", // amber accent — emphasis stands out from cream body
			inlineCode: "rgb(224,164,82)",
			code: "rgb(216,207,194)",
			codeBg: "rgb(36,31,24)",
			quote: "rgb(152,140,122)",
			listMarker: "rgb(224,164,82)",
			link: "rgb(138,186,232)",
			border: "rgb(94,82,66)",
		},
	},
	// ── Vivid family: five unconventional palettes, one hue each. All keep the
	//    dark ground + light prompt contract; only the accent character changes.
	phosphor: {
		// Old CRT green monochrome, a P1-phosphor terminal glowing in the dark.
		name: "phosphor",
		presentation: "graphite",
		toolName: "rgb(126,231,135)",
		toolTitle: "rgb(150,230,160)",
		toolTarget: "rgb(120,220,180)",
		toolMeta: "rgb(90,150,100)",
		toolRange: "rgb(180,230,120)",
		toolDiffContext: "rgb(80,140,90)",
		toolDiffAdded: "rgb(113,214,154)",
		toolDiffRemoved: "rgb(255,255,255)",
		syntaxKeyword: "rgb(126,231,135)",
		syntaxType: "rgb(160,240,170)",
		syntaxNumber: "rgb(180,230,120)",
		syntaxString: "rgb(140,235,180)",
		syntaxComment: "rgb(80,140,90)",
		syntaxFunction: "rgb(200,240,190)",
		syntaxVariable: "rgb(150,230,160)",
		syntaxOperator: "rgb(126,231,135)",
		syntaxPunctuation: "rgb(110,190,115)",
		toolPendingBg: "rgb(14,30,18)",
		toolSuccessBg: "rgb(12,34,20)",
		toolErrorBg: "rgb(52,24,18)",
		header: "rgb(126,231,135)",
		user: WHITE,
		userBg: "rgb(10,20,12)",
		assistantBg: "rgb(7,15,9)",
		diffBg: "rgb(12,40,24)",
		assistant: "rgb(150,230,160)",
		thinking: "rgb(80,140,90)",
		toolRunning: "rgb(126,231,135)",
		toolOk: "rgb(120,220,120)",
		toolError: "rgb(230,120,90)",
		system: "rgb(90,150,100)",
		permission: "rgb(180,230,120)",
		question: "rgb(140,235,180)",
		prompt: WHITE,
		markdown: {
			heading: "rgb(74,255,120)", // bright phosphor green — bold pops off the green body
			inlineCode: "rgb(180,230,120)",
			code: "rgb(140,210,150)",
			codeBg: "rgb(8,18,10)",
			quote: "rgb(90,150,100)",
			listMarker: "rgb(120,200,120)",
			link: "rgb(120,220,180)",
			border: "rgb(40,90,50)",
		},
	},
	synthwave: {
		// 1984 neon: hot magenta sun, cyan grid, over a deep-indigo night.
		name: "synthwave",
		presentation: "amethyst",
		toolName: "rgb(255,110,199)",
		toolTitle: "rgb(238,230,250)",
		toolTarget: "rgb(120,225,240)",
		toolMeta: "rgb(150,120,190)",
		toolRange: "rgb(255,200,110)",
		toolDiffContext: "rgb(130,105,170)",
		toolDiffAdded: "rgb(113,214,154)",
		toolDiffRemoved: "rgb(255,255,255)",
		syntaxKeyword: "rgb(255,110,199)",
		syntaxType: "rgb(255,140,210)",
		syntaxNumber: "rgb(255,200,110)",
		syntaxString: "rgb(120,225,240)",
		syntaxComment: "rgb(130,100,170)",
		syntaxFunction: "rgb(150,240,220)",
		syntaxVariable: "rgb(200,170,250)",
		syntaxOperator: "rgb(238,230,250)",
		syntaxPunctuation: "rgb(170,140,210)",
		toolPendingBg: "rgb(36,24,54)",
		toolSuccessBg: "rgb(22,46,42)",
		toolErrorBg: "rgb(58,26,44)",
		header: "rgb(255,110,199)",
		user: "rgb(245,235,255)",
		userBg: "rgb(30,20,45)",
		assistantBg: "rgb(22,15,35)",
		diffBg: "rgb(20,45,45)",
		assistant: "rgb(238,230,250)",
		thinking: "rgb(150,120,190)",
		toolRunning: "rgb(120,225,240)",
		toolOk: "rgb(90,230,180)",
		toolError: "rgb(255,90,140)",
		system: "rgb(150,120,190)",
		permission: "rgb(255,200,110)",
		question: "rgb(120,225,240)",
		prompt: "rgb(245,235,255)",
		markdown: {
			heading: "rgb(255,140,210)",
			inlineCode: "rgb(120,225,240)",
			code: "rgb(220,210,240)",
			codeBg: "rgb(24,16,38)",
			quote: "rgb(150,120,190)",
			listMarker: "rgb(255,110,199)",
			link: "rgb(120,225,240)",
			border: "rgb(70,50,100)",
		},
	},
	abyss: {
		// Bioluminescent deep sea: teal light in the black of the trench.
		name: "abyss",
		presentation: "cobalt",
		toolName: "rgb(80,220,210)",
		toolTitle: "rgb(210,235,238)",
		toolTarget: "rgb(90,190,230)",
		toolMeta: "rgb(90,130,140)",
		toolRange: "rgb(130,210,230)",
		toolDiffContext: "rgb(80,118,128)",
		toolDiffAdded: "rgb(113,214,154)",
		toolDiffRemoved: "rgb(255,255,255)",
		syntaxKeyword: "rgb(80,220,210)",
		syntaxType: "rgb(110,225,225)",
		syntaxNumber: "rgb(120,200,220)",
		syntaxString: "rgb(140,235,190)",
		syntaxComment: "rgb(80,125,135)",
		syntaxFunction: "rgb(150,215,245)",
		syntaxVariable: "rgb(170,235,235)",
		syntaxOperator: "rgb(190,225,230)",
		syntaxPunctuation: "rgb(120,165,175)",
		toolPendingBg: "rgb(14,32,42)",
		toolSuccessBg: "rgb(12,40,36)",
		toolErrorBg: "rgb(56,28,26)",
		header: "rgb(80,220,210)",
		user: WHITE,
		userBg: "rgb(10,22,30)",
		assistantBg: "rgb(7,16,23)",
		diffBg: "rgb(10,45,42)",
		assistant: "rgb(210,235,238)",
		thinking: "rgb(90,130,140)",
		toolRunning: "rgb(80,220,210)",
		toolOk: "rgb(70,205,160)",
		toolError: "rgb(240,120,110)",
		system: "rgb(90,130,140)",
		permission: "rgb(120,200,220)",
		question: "rgb(110,225,225)",
		prompt: WHITE,
		screenBg: "rgb(10,16,24)", // abyssal blue
		markdown: {
			heading: "rgb(80,220,210)", // abyss teal accent — emphasis stands out from ice body
			inlineCode: "rgb(110,225,225)",
			code: "rgb(190,220,225)",
			codeBg: "rgb(8,18,25)",
			quote: "rgb(90,130,140)",
			listMarker: "rgb(80,220,210)",
			link: "rgb(90,190,230)",
			border: "rgb(30,70,80)",
		},
	},
	ember: {
		// Molten rock cooling: orange heat over charcoal, a forge at night.
		name: "ember",
		presentation: "amber",
		toolName: "rgb(255,140,70)",
		toolTitle: "rgb(240,222,210)",
		toolTarget: "rgb(230,150,90)",
		toolMeta: "rgb(160,110,90)",
		toolRange: "rgb(255,190,90)",
		toolDiffContext: "rgb(150,104,86)",
		toolDiffAdded: "rgb(113,214,154)",
		toolDiffRemoved: "rgb(255,255,255)",
		syntaxKeyword: "rgb(255,140,70)",
		syntaxType: "rgb(255,175,90)",
		syntaxNumber: "rgb(255,190,90)",
		syntaxString: "rgb(200,190,90)",
		syntaxComment: "rgb(160,110,90)",
		syntaxFunction: "rgb(255,205,140)",
		syntaxVariable: "rgb(240,222,210)",
		syntaxOperator: "rgb(230,180,150)",
		syntaxPunctuation: "rgb(190,140,115)",
		toolPendingBg: "rgb(44,28,20)",
		toolSuccessBg: "rgb(36,44,26)",
		toolErrorBg: "rgb(60,28,22)",
		header: "rgb(255,140,70)",
		user: WHITE,
		userBg: "rgb(32,20,16)",
		assistantBg: "rgb(24,14,11)",
		diffBg: "rgb(20,45,30)",
		assistant: "rgb(240,222,210)",
		thinking: "rgb(160,110,90)",
		toolRunning: "rgb(255,140,70)",
		toolOk: "rgb(200,190,90)",
		toolError: "rgb(240,90,70)",
		system: "rgb(160,110,90)",
		permission: "rgb(255,190,90)",
		question: "rgb(245,170,110)",
		prompt: WHITE,
		markdown: {
			heading: "rgb(255,170,110)",
			inlineCode: "rgb(255,175,90)",
			code: "rgb(230,205,190)",
			codeBg: "rgb(26,16,12)",
			quote: "rgb(160,110,90)",
			listMarker: "rgb(255,140,70)",
			link: "rgb(230,150,90)",
			border: "rgb(90,55,40)",
		},
	},
	sakura: {
		// Cherry blossom at dusk: soft pink and lavender over dark plum.
		name: "sakura",
		presentation: "amethyst",
		toolName: "rgb(240,160,195)",
		toolTitle: "rgb(244,232,240)",
		toolTarget: "rgb(190,170,230)",
		toolMeta: "rgb(170,135,160)",
		toolRange: "rgb(230,190,140)",
		toolDiffContext: "rgb(150,120,142)",
		toolDiffAdded: "rgb(113,214,154)",
		toolDiffRemoved: "rgb(255,255,255)",
		syntaxKeyword: "rgb(255,170,205)",
		syntaxType: "rgb(200,165,225)",
		syntaxNumber: "rgb(230,190,140)",
		syntaxString: "rgb(160,210,170)",
		syntaxComment: "rgb(160,125,150)",
		syntaxFunction: "rgb(190,170,230)",
		syntaxVariable: "rgb(230,180,210)",
		syntaxOperator: "rgb(230,190,215)",
		syntaxPunctuation: "rgb(185,150,175)",
		toolPendingBg: "rgb(46,32,42)",
		toolSuccessBg: "rgb(32,44,34)",
		toolErrorBg: "rgb(58,30,38)",
		header: "rgb(255,170,205)",
		user: "rgb(250,240,245)",
		userBg: "rgb(38,28,36)",
		assistantBg: "rgb(29,20,27)",
		diffBg: "rgb(22,42,38)",
		assistant: "rgb(244,232,240)",
		thinking: "rgb(170,135,160)",
		toolRunning: "rgb(240,160,195)",
		toolOk: "rgb(160,200,155)",
		toolError: "rgb(232,110,130)",
		system: "rgb(170,135,160)",
		permission: "rgb(230,190,140)",
		question: "rgb(200,165,225)",
		prompt: "rgb(250,240,245)",
		markdown: {
			heading: "rgb(255,190,215)",
			inlineCode: "rgb(230,160,200)",
			code: "rgb(238,225,235)",
			codeBg: "rgb(30,22,30)",
			quote: "rgb(170,135,160)",
			listMarker: "rgb(240,160,195)",
			link: "rgb(190,170,230)",
			border: "rgb(70,52,66)",
		},
	},
	// Nakata's own signature: a single neon-lime accent burning on pure black,
	// braille spinner, cyan code refs. Modeled on the "any model, any provider"
	// harness aesthetic. Needs a truecolor terminal (Ghostty/iTerm/Alacritty);
	// Apple Terminal clamps the lime to a duller 256-colour approximation.
	svelka: {
		// ZERO-faithful: neutral ground + a single neon-lime ACCENT. Lime only at
		// live points (brand name, spinner, tool-ok, list/inline-code); heading
		// and body text stay neutral, so it reads UI-friendly, not "drowned in green".
		name: "svelka",
		presentation: "cobalt",
		toolName: "rgb(166,226,46)",
		toolTitle: "rgb(212,212,212)",
		toolTarget: "rgb(156,220,254)", // light blue-grey — paths/patterns read as info, not accent
		toolMeta: "rgb(132,132,132)",
		toolRange: "rgb(139,139,148)", // neutral grey — diff headers stay quiet
		toolDiffContext: "rgb(120,120,120)",
		toolDiffAdded: "ansi:green", // terminal-palette vivid green for + lines
		toolDiffRemoved: "ansi:red", // terminal-palette red for - lines
		syntaxKeyword: "rgb(166,226,46)",
		syntaxType: "rgb(190,240,100)",
		syntaxNumber: "rgb(220,200,120)",
		syntaxString: "rgb(120,205,240)",
		syntaxComment: "rgb(110,110,110)",
		syntaxFunction: "rgb(230,245,180)",
		syntaxVariable: "rgb(212,212,212)",
		syntaxOperator: "rgb(200,200,200)",
		syntaxPunctuation: "rgb(150,150,150)",
		toolPendingBg: "rgb(34,34,26)",
		toolSuccessBg: "rgb(26,38,20)",
		toolErrorBg: "rgb(56,30,26)",
		header: "rgb(166,226,46)", // sadece "Nakata" marka kelimesi, lime accent
		user: WHITE,
		userBg: "rgb(20,20,20)",
		assistantBg: "rgb(14,14,14)",
		diffBg: "rgb(16,45,26)", // diff green band (green/red in ZERO too)
		diffAddBg: "rgb(24,64,38)",
		diffAddFg: "rgb(80,250,123)",
		diffRemoveBg: "rgb(80,30,24)",
		assistant: "rgb(246,246,246)", // the old 224 was too pale; near-white vs the reference CLI
		thinking: "rgb(128,128,128)",
		toolRunning: "rgb(166,226,46)", // spinner accent
		toolOk: "rgb(140,216,70)", // tool-ok accent
		toolError: "rgb(240,110,88)",
		system: "rgb(132,132,132)", // neutral gray (old greenish tone removed)
		permission: "rgb(220,200,120)",
		question: "rgb(120,205,240)",
		prompt: WHITE,
		markdown: {
			heading: "rgb(198,244,120)", // lime accent — emphasis stands out from white body
			inlineCode: "rgb(190,240,100)", // lime accent
			code: "rgb(212,212,212)",
			codeBg: "rgb(12,12,12)",
			quote: "rgb(132,132,132)",
			listMarker: "rgb(166,226,46)", // lime accent
			link: "rgb(120,205,240)",
			border: "rgb(60,60,60)",
		},
	},
	"cyan-lab": {
		// Calm technical workspace: cyan marks live state, ice-white carries
		// content, and petrol greys keep long sessions readable without glare.
		name: "cyan-lab",
		presentation: "cobalt",
		toolName: "rgb(72,229,210)",
		toolTitle: "rgb(217,244,242)",
		toolTarget: "rgb(116,241,223)",
		toolMeta: "rgb(103,146,154)",
		toolRange: "rgb(255,215,120)",
		toolDiffContext: "rgb(90,130,138)",
		toolDiffAdded: "rgb(113,214,154)",
		toolDiffRemoved: "rgb(255,255,255)",
		syntaxKeyword: "rgb(72,229,210)",
		syntaxType: "rgb(116,241,223)",
		syntaxNumber: "rgb(255,205,120)",
		syntaxString: "rgb(150,235,190)",
		syntaxComment: "rgb(96,136,144)",
		syntaxFunction: "rgb(160,225,250)",
		syntaxVariable: "rgb(217,244,242)",
		syntaxOperator: "rgb(180,220,220)",
		syntaxPunctuation: "rgb(120,170,175)",
		toolPendingBg: "rgb(14,40,46)",
		toolSuccessBg: "rgb(12,42,32)",
		toolErrorBg: "rgb(56,28,26)",
		header: "rgb(72,229,210)",
		user: "rgb(223,243,245)",
		userBg: "rgb(13,34,41)",
		assistantBg: "rgb(9,27,33)",
		diffBg: "rgb(10,49,43)",
		assistant: "rgb(217,244,242)",
		thinking: "rgb(103,146,154)",
		toolRunning: "rgb(72,229,210)",
		toolOk: "rgb(121,229,143)",
		toolError: "rgb(244,117,114)",
		system: "rgb(103,146,154)",
		permission: "rgb(116,241,223)",
		question: "rgb(116,241,223)",
		prompt: "rgb(217,244,242)",
		markdown: {
			heading: "rgb(116,241,223)", // cyan accent — emphasis reads apart from ice-white body
			inlineCode: "rgb(116,241,223)",
			code: "rgb(182,207,204)",
			codeBg: "rgb(7,21,26)",
			quote: "rgb(103,146,154)",
			listMarker: "rgb(72,229,210)",
			link: "rgb(116,241,223)",
			border: "rgb(36,86,98)",
		},
	},
	sailor: {
		// Moonlight-prism palette: a crescent-gold accent and sailor-pink live
		// state on a deep night-indigo ground. The user enters as moonlight
		// white, the assistant answers in a soft rose-silver, and the prompt
		// returns to moonlight — a call-and-response across the night sky, not a
		// gradient. Gold marks the crescent (header/links), pink marks live
		// state, rose-red marks error. No character names: only the crescent
		// ☾ and sparkle ✦ glyphs carry the identity.
		name: "sailor",
		presentation: "sailor",
		toolName: "rgb(255,205,110)", // crescent gold
		toolTitle: "rgb(240,225,240)",
		toolTarget: "rgb(255,150,190)", // sailor pink
		toolMeta: "rgb(150,135,175)",
		toolRange: "rgb(255,205,110)", // crescent gold
		toolDiffContext: "rgb(120,105,150)",
		toolDiffAdded: "rgb(120,230,170)", // soft mint
		toolDiffRemoved: "rgb(255,90,110)", // rose red
		syntaxKeyword: "rgb(255,150,190)", // sailor pink
		syntaxType: "rgb(255,205,110)", // crescent gold
		syntaxNumber: "rgb(255,205,110)",
		syntaxString: "rgb(120,230,170)", // soft mint
		syntaxComment: "rgb(120,105,150)",
		syntaxFunction: "rgb(170,200,255)", // moonlight blue
		syntaxVariable: "rgb(240,225,240)",
		syntaxOperator: "rgb(200,185,215)",
		syntaxPunctuation: "rgb(150,135,175)",
		toolPendingBg: "rgb(40,28,52)",
		toolSuccessBg: "rgb(20,44,36)",
		toolErrorBg: "rgb(56,24,36)",
		header: "rgb(255,205,110)", // crescent gold
		user: WHITE,
		userBg: "rgb(28,22,44)",
		assistantBg: "rgb(20,16,34)",
		diffBg: "rgb(20,44,36)",
		assistant: "rgb(240,225,240)", // rose-silver
		thinking: "rgb(170,140,190)", // muted lavender-pink
		toolRunning: "rgb(255,150,190)", // sailor pink pulse
		toolOk: "rgb(120,230,170)", // soft mint, success
		toolError: "rgb(255,90,110)", // rose red
		system: "rgb(150,135,175)",
		permission: "rgb(255,205,110)", // crescent gold
		question: "rgb(255,150,190)", // sailor pink
		prompt: WHITE,
		screenBg: "rgb(14,12,24)", // deep night indigo
		markdown: {
			heading: "rgb(255,205,110)", // crescent gold headings
			inlineCode: "rgb(255,150,190)", // sailor pink
			code: "rgb(235,220,235)",
			codeBg: "rgb(18,15,30)",
			quote: "rgb(150,135,175)",
			listMarker: "rgb(255,205,110)", // crescent gold
			link: "rgb(255,150,190)", // sailor pink
			border: "rgb(60,48,84)",
		},
	},
	// Slate: near-black obsidian ground with mint-teal + ice-blue accents.
	// Palette SAMPLED pixel-by-pixel from a reference night TUI (not guessed):
	// bg (16,16,16), regular body grey (164), bold/user pure white, h1 mint-teal
	// (120,254,221), section header ice-blue (181,226,255), calm-grey thinking
	// (155). The clean/pro feel comes from a flat near-black canvas + cool bright
	// accents + grey body with white bold. Full screenBg. Opt-in only.
	slate: {
		name: "slate",
		presentation: "graphite",
		toolName: "rgb(170,119,158)", // leylak mor (sampled #AA779E)
		toolTitle: "rgb(232,232,232)",
		toolTarget: "rgb(198,146,184)", // açık mor vurgu
		toolMeta: "rgb(155,155,155)",
		toolRange: "rgb(198,146,184)", // açık mor
		toolDiffContext: "rgb(128,128,128)",
		toolDiffAdded: "rgb(198,146,184)", // açık mor (eklenen satır)
		toolDiffRemoved: "rgb(220,80,72)", // kırmızı (silinen satır)
		syntaxKeyword: "rgb(170,119,158)", // leylak mor
		syntaxType: "rgb(198,146,184)", // açık mor
		syntaxNumber: "rgb(224,235,215)", // kırık beyaz (sampled #E0EBD7)
		syntaxString: "rgb(214,178,206)", // soluk mor
		syntaxComment: "rgb(120,120,120)",
		syntaxFunction: "rgb(224,235,215)", // kırık beyaz
		syntaxVariable: "rgb(235,235,235)", // beyaza yakın
		syntaxOperator: "rgb(200,200,200)",
		syntaxPunctuation: "rgb(150,150,150)",
		toolPendingBg: "rgb(30,36,38)",
		toolSuccessBg: "rgb(45,31,42)", // loş mor zemin (sampled #2D1F2A)
		toolErrorBg: "rgb(58,25,27)", // kırmızımsı koyu zemin
		header: "rgb(160,28,21)", // sıcak kırmızı (sampled #A01C15)
		user: WHITE,
		userBg: "rgb(36,36,36)", // distinct lighter user band (sampled)
		assistantBg: "rgb(27,27,27)",
		diffBg: "rgb(45,31,42)", // loş mor zemin
		assistant: "rgb(170,119,158)", // leylak mor (sampled)
		thinking: "rgb(155,155,155)", // calm "thought for 2s" grey (sampled)
		toolRunning: "rgb(198,146,184)", // mor status pulse
		toolOk: "rgb(170,119,158)",
		toolError: "rgb(220,80,72)", // açık kırmızı (sampled #AC4745 türevi)
		system: "rgb(140,140,140)",
		permission: "rgb(198,146,184)", // açık mor
		question: "rgb(224,235,215)", // kırık beyaz (sampled)
		prompt: WHITE,
		screenBg: "rgb(16,16,16)", // near-black obsidian canvas (sampled)
		markdown: {
			heading: "rgb(224,235,215)", // kırık beyaz başlıklar
			inlineCode: "rgb(198,146,184)", // açık mor
			code: "rgb(164,164,164)",
			codeBg: "rgb(24,24,24)",
			quote: "rgb(120,120,120)",
			listMarker: "rgb(159,159,159)", // muted · bullets (sampled)
			link: "rgb(198,146,184)", // açık mor
			border: "rgb(48,48,48)",
		},
	},
	// Forging: hot metal over a dark iron anvil. Molten amber-orange accents,
	// white-hot sparks, and cooling steel greys. A forge at work in the dark.
	forging: {
		name: "forging",
		presentation: "amber",
		toolName: "rgb(255,160,60)",
		toolTitle: "rgb(232,224,214)",
		toolTarget: "rgb(255,190,120)",
		toolMeta: "rgb(140,120,100)",
		toolRange: "rgb(255,215,130)",
		toolDiffContext: "rgb(132,114,96)",
		toolDiffAdded: "rgb(113,214,154)",
		toolDiffRemoved: "rgb(255,255,255)",
		syntaxKeyword: "rgb(255,160,60)",
		syntaxType: "rgb(255,200,110)",
		syntaxNumber: "rgb(240,190,100)",
		syntaxString: "rgb(210,190,120)",
		syntaxComment: "rgb(140,120,100)",
		syntaxFunction: "rgb(255,220,150)",
		syntaxVariable: "rgb(232,224,214)",
		syntaxOperator: "rgb(215,195,170)",
		syntaxPunctuation: "rgb(175,155,135)",
		toolPendingBg: "rgb(46,34,24)",
		toolSuccessBg: "rgb(36,44,28)",
		toolErrorBg: "rgb(62,32,24)",
		header: "rgb(255,160,60)", // molten amber
		user: WHITE,
		userBg: "rgb(34,26,20)",
		assistantBg: "rgb(26,19,14)",
		diffBg: "rgb(18,42,30)",
		assistant: "rgb(232,224,214)",
		thinking: "rgb(150,130,110)",
		toolRunning: "rgb(255,180,80)", // white-hot spark
		toolOk: "rgb(200,190,90)",
		toolError: "rgb(240,100,70)",
		system: "rgb(140,120,100)",
		permission: "rgb(240,190,100)",
		question: "rgb(255,200,130)",
		prompt: WHITE,
		screenBg: "rgb(14,12,10)", // dark iron
		markdown: {
			heading: "rgb(255,180,100)",
			inlineCode: "rgb(255,170,80)",
			code: "rgb(210,200,188)",
			codeBg: "rgb(22,18,14)",
			quote: "rgb(140,120,100)",
			listMarker: "rgb(255,160,60)",
			link: "rgb(255,190,120)",
			border: "rgb(70,52,36)",
		},
	},
	// Waving: deep ocean swell with cyan-crest accents. Rolling teal waves
	// over abyssal blue, white foam highlights, calm underwater feel.
	waving: {
		name: "waving",
		presentation: "cobalt",
		toolName: "rgb(80,220,210)",
		toolTitle: "rgb(210,232,238)",
		toolTarget: "rgb(100,200,235)",
		toolMeta: "rgb(90,140,160)",
		toolRange: "rgb(130,210,230)",
		toolDiffContext: "rgb(82,126,142)",
		toolDiffAdded: "rgb(113,214,154)",
		toolDiffRemoved: "rgb(255,255,255)",
		syntaxKeyword: "rgb(80,220,210)",
		syntaxType: "rgb(120,225,235)",
		syntaxNumber: "rgb(130,210,230)",
		syntaxString: "rgb(140,235,185)",
		syntaxComment: "rgb(84,128,145)",
		syntaxFunction: "rgb(160,225,250)",
		syntaxVariable: "rgb(185,215,222)",
		syntaxOperator: "rgb(185,220,228)",
		syntaxPunctuation: "rgb(125,168,180)",
		toolPendingBg: "rgb(16,38,50)",
		toolSuccessBg: "rgb(12,42,36)",
		toolErrorBg: "rgb(56,30,26)",
		header: "rgb(80,220,210)", // wave crest cyan
		user: WHITE,
		userBg: "rgb(14,28,40)",
		assistantBg: "rgb(10,21,31)",
		diffBg: "rgb(12,44,40)",
		assistant: "rgb(210,232,238)",
		thinking: "rgb(90,140,160)",
		toolRunning: "rgb(100,230,220)", // rolling wave
		toolOk: "rgb(80,210,180)",
		toolError: "rgb(240,120,110)",
		system: "rgb(90,140,160)",
		permission: "rgb(130,210,230)",
		question: "rgb(120,225,235)",
		prompt: WHITE,
		screenBg: "rgb(10,16,24)", // abyssal blue
		markdown: {
			heading: "rgb(80,220,210)", // wave-crest teal accent — stronger than the pale body
			inlineCode: "rgb(110,225,225)",
			code: "rgb(185,215,222)",
			codeBg: "rgb(12,20,30)",
			quote: "rgb(90,140,160)",
			listMarker: "rgb(80,220,210)",
			link: "rgb(100,200,235)",
			border: "rgb(30,65,80)",
		},
	},
	// Nakata original: multi-model sessions as a loom. Deep indigo workshop
	// canvas, one warm thread-gold for live state only (spinner, header accent,
	// list markers). Cool warp silver for body text so gold never floods the
	// session. Full screenBg; opt-in only. Not a rival-CLI clone.
	loom: {
		name: "loom",
		presentation: "graphite",
		toolName: "rgb(232,188,96)",
		toolTitle: "rgb(216,220,232)",
		toolTarget: "rgb(160,175,230)",
		toolMeta: "rgb(98,108,140)",
		toolRange: "rgb(210,170,100)",
		toolDiffContext: "rgb(92,102,134)",
		toolDiffAdded: "rgb(113,214,154)",
		toolDiffRemoved: "rgb(255,255,255)",
		syntaxKeyword: "rgb(232,188,96)",
		syntaxType: "rgb(160,175,230)",
		syntaxNumber: "rgb(210,180,120)",
		syntaxString: "rgb(150,170,220)",
		syntaxComment: "rgb(92,102,134)",
		syntaxFunction: "rgb(230,205,140)",
		syntaxVariable: "rgb(216,220,232)",
		syntaxOperator: "rgb(190,195,215)",
		syntaxPunctuation: "rgb(140,148,175)",
		toolPendingBg: "rgb(30,34,52)",
		toolSuccessBg: "rgb(22,40,34)",
		toolErrorBg: "rgb(54,28,34)",
		header: "rgb(220,190,130)",
		user: WHITE,
		userBg: "rgb(22,26,44)",
		assistantBg: "rgb(16,19,35)",
		diffBg: "rgb(16,40,34)",
		assistant: "rgb(216,220,232)",
		thinking: "rgb(108,116,148)",
		// Live shuttle: thread gold must clear the indigo field.
		toolRunning: "rgb(232,188,96)",
		toolOk: "rgb(110,186,150)",
		toolError: "rgb(224,100,110)",
		system: "rgb(98,108,140)",
		permission: "rgb(210,170,100)",
		question: "rgb(150,170,220)",
		prompt: WHITE,
		screenBg: "rgb(12,14,26)",
		markdown: {
			heading: "rgb(232,210,160)",
			inlineCode: "rgb(210,180,120)",
			code: "rgb(200,206,220)",
			codeBg: "rgb(18,20,34)",
			quote: "rgb(100,110,145)",
			listMarker: "rgb(232,188,96)",
			link: "rgb(160,175,230)",
			border: "rgb(42,48,72)",
		},
	},
	lava: {
		name: "lava",
		presentation: "cobalt",
		toolName: "rgb(255,140,110)",
		toolTitle: "rgb(225,220,218)",
		toolTarget: "rgb(120,190,240)",
		toolMeta: "rgb(145,135,130)",
		toolRange: "rgb(230,190,120)",
		toolDiffContext: "rgb(134,124,120)",
		toolDiffAdded: "rgb(113,214,154)",
		toolDiffRemoved: "rgb(255,255,255)",
		syntaxKeyword: "rgb(255,140,110)",
		syntaxType: "rgb(255,180,140)",
		syntaxNumber: "rgb(230,190,120)",
		syntaxString: "rgb(120,200,240)",
		syntaxComment: "rgb(138,128,122)",
		syntaxFunction: "rgb(255,205,170)",
		syntaxVariable: "rgb(225,220,218)",
		syntaxOperator: "rgb(210,190,185)",
		syntaxPunctuation: "rgb(170,155,150)",
		toolPendingBg: "rgb(46,32,28)",
		toolSuccessBg: "rgb(26,42,34)",
		toolErrorBg: "rgb(60,30,30)",
		header: "rgb(255,140,110)",
		user: WHITE,
		userBg: "rgb(35,25,22)",
		assistantBg: "rgb(27,18,15)",
		diffBg: "rgb(18,42,35)",
		assistant: "rgb(225,220,218)",
		thinking: "rgb(145,135,130)",
		toolRunning: "rgb(255,140,110)",
		toolOk: "rgb(120,220,160)",
		toolError: "rgb(255,90,90)",
		system: "rgb(145,135,130)",
		permission: "rgb(230,190,120)",
		question: "rgb(120,200,240)",
		prompt: WHITE,
		screenBg: "rgb(18,18,20)",
		markdown: {
			heading: "rgb(255,140,110)",
			inlineCode: "rgb(255,160,130)",
			code: "rgb(205,200,198)",
			codeBg: "rgb(24,22,20)",
			quote: "rgb(145,135,130)",
			listMarker: "rgb(255,140,110)",
			link: "rgb(120,190,240)",
			border: "rgb(60,48,42)",
		},
	},
	// Onyx: colour-blind-safe on the terminal's own dark ground (no screenBg,
	// so it sits on whatever dark background the terminal already has, like a
	// daltonized dark palette). Status never leans on red/green alone: success
	// is BLUE (51,153,255) not green, added-diff is dark blue not green, so
	// deuteranopia still reads the state. White body text, warm amber for
	// brand/headings, light blue for interactive/live.
	onyx: {
		name: "onyx",
		presentation: "cobalt",
		toolName: "rgb(56,189,248)",
		toolTitle: "rgb(220,220,225)",
		toolTarget: "rgb(141,127,192)",
		toolMeta: "rgb(161,161,170)",
		toolRange: "rgb(245,158,11)",
		toolDiffContext: "rgb(139,139,148)",
		// Colour-blind-safe pair: blue add / orange remove.
		toolDiffAdded: "rgb(113,214,154)",
		toolDiffRemoved: "rgb(255,255,255)",
		syntaxKeyword: "rgb(56,189,248)",
		syntaxType: "rgb(141,127,192)",
		syntaxNumber: "rgb(245,158,11)",
		syntaxString: "rgb(150,220,190)",
		syntaxComment: "rgb(120,120,132)",
		syntaxFunction: "rgb(252,211,77)",
		syntaxVariable: "rgb(214,214,222)",
		syntaxOperator: "rgb(200,200,208)",
		syntaxPunctuation: "rgb(160,160,170)",
		toolPendingBg: "rgb(28,30,40)",
		toolSuccessBg: "rgb(22,38,32)",
		toolErrorBg: "rgb(54,26,26)",
		header: "rgb(255,153,51)",
		user: WHITE,
		userBg: "rgb(38,38,38)",
		assistantBg: "rgb(29,29,29)",
		diffBg: "rgb(18,32,42)",
		// Added stays BLUE here (colour-blind-safe set), so the add band is a
		// blue tint, not the family's green; remove is brightness-separated.
		diffAddBg: "rgb(14,30,44)",
		diffAddFg: "rgb(51,153,255)",
		diffRemoveBg: "rgb(52,24,24)",
		assistant: "rgb(229,229,229)",
		thinking: "rgb(153,153,153)",
		toolRunning: "rgb(153,204,255)",
		toolOk: "rgb(51,153,255)",
		toolError: "rgb(255,102,102)",
		system: "rgb(153,153,153)",
		permission: "rgb(153,204,255)",
		question: "rgb(153,204,255)",
		prompt: WHITE,
		markdown: {
			heading: "rgb(255,153,51)",
			inlineCode: "rgb(255,204,0)",
			code: "rgb(212,212,212)",
			codeBg: "rgb(30,30,30)",
			quote: "rgb(153,153,153)",
			listMarker: "rgb(255,153,51)",
			link: "rgb(51,153,255)",
			border: "rgb(80,80,80)",
		},
	},
	obsidian: {
		name: "obsidian",
		presentation: "graphite",
		toolName: "rgb(181,226,255)",
		toolTitle: "rgb(232,232,236)",
		toolTarget: "rgb(56,189,248)",
		toolMeta: "rgb(139,139,148)",
		toolRange: "rgb(245,158,11)",
		toolDiffContext: "rgb(128,128,136)",
		toolDiffAdded: "rgb(113,214,154)",
		toolDiffRemoved: "rgb(255,255,255)",
		syntaxKeyword: "rgb(86,156,214)",
		syntaxType: "rgb(78,201,176)",
		syntaxNumber: "rgb(181,206,168)",
		syntaxString: "rgb(206,145,120)",
		syntaxComment: "rgb(106,153,85)",
		syntaxFunction: "rgb(220,220,170)",
		syntaxVariable: "rgb(156,220,254)",
		syntaxOperator: "rgb(212,212,212)",
		syntaxPunctuation: "rgb(212,212,212)",
		toolPendingBg: "rgb(28,28,36)",
		toolSuccessBg: "rgb(24,38,30)",
		toolErrorBg: "rgb(50,28,30)",
		header: "rgb(244,244,245)",
		user: WHITE,
		userBg: "rgb(26,26,31)",
		assistantBg: "rgb(19,19,24)",
		diffBg: "rgb(1,95,0)",
		diffAddBg: "rgb(1,95,0)",
		diffRemoveBg: "rgb(94,0,0)",
		assistant: "rgb(244,244,245)",
		thinking: "rgb(139,139,148)",
		toolRunning: "rgb(141,127,192)",
		toolOk: "rgb(125,168,118)",
		toolError: "rgb(208,111,130)",
		system: "rgb(161,161,170)",
		permission: "rgb(245,158,11)",
		question: "rgb(56,189,248)",
		prompt: WHITE,
		screenBg: "rgb(5,5,6)",
		markdown: {
			heading: "rgb(141,127,192)",
			inlineCode: "rgb(56,189,248)",
			code: "rgb(139,168,136)",
			codeBg: "rgb(13,13,16)",
			quote: "rgb(161,161,170)",
			listMarker: "rgb(161,161,170)",
			link: "rgb(56,189,248)",
			border: "rgb(82,82,91)",
		},
	},
	// Graphite-flat dark preset, mint alias target. Live-extracted terminal
	// palette silhouette: true-black ground, terracotta accent rgb(215,119,87),
	// lavanta permission rgb(177,185,249), teal planMode rgb(72,150,140),
	// spinner rgb(147,165,255), and the success/error/warning/diff pair set.
	// presentation stays "graphite" so the rendering profile is the existing
	// flat flow, not a new layout.
	mint: {
		name: "mint",
		presentation: "graphite",
		toolName: "rgb(215,119,87)",
		toolTitle: "rgb(255,255,255)",
		toolTarget: "rgb(71,130,200)",
		toolMeta: "rgb(80,80,80)",
		toolRange: "rgb(255,193,7)",
		toolDiffContext: "rgb(71,88,74)",
		toolDiffAdded: "rgb(56,166,96)",
		toolDiffRemoved: "rgb(179,89,107)",
		syntaxKeyword: "rgb(155,130,200)",
		syntaxType: "rgb(130,170,220)",
		syntaxNumber: "rgb(245,139,87)",
		syntaxString: "rgb(145,200,130)",
		syntaxComment: "rgb(80,80,80)",
		syntaxFunction: "rgb(200,130,180)",
		syntaxVariable: "rgb(250,195,95)",
		syntaxOperator: "rgb(255,255,255)",
		syntaxPunctuation: "rgb(153,153,153)",
		toolPendingBg: "rgb(38,38,38)",
		toolSuccessBg: "rgb(34,92,43)",
		toolErrorBg: "rgb(122,41,54)",
		header: "rgb(215,119,87)",
		user: "rgb(255,255,255)",
		userBg: "rgb(55,55,55)",
		assistantBg: "rgb(0,0,0)",
		diffBg: "rgb(34,92,43)",
		diffAddBg: "rgb(34,92,43)",
		diffRemoveBg: "rgb(122,41,54)",
		assistant: "rgb(255,255,255)",
		thinking: "rgb(153,153,153)",
		toolRunning: "rgb(147,165,255)",
		toolOk: "rgb(78,186,101)",
		toolError: "rgb(255,107,128)",
		system: "rgb(153,153,153)",
		permission: "rgb(177,185,249)",
		question: "rgb(72,150,140)",
		prompt: "rgb(255,255,255)",
		screenBg: "rgb(0,0,0)",
		markdown: {
			heading: "rgb(215,119,87)",
			inlineCode: "rgb(215,119,87)",
			code: "rgb(255,255,255)",
			codeBg: "rgb(55,55,55)",
			quote: "rgb(153,153,153)",
			listMarker: "rgb(215,119,87)",
			link: "rgb(71,130,200)",
			border: "rgb(136,136,136)",
		},
	},
	// Eva: Neon Genesis Evangelion. NERV turuncusu canlı durumu taşır,
	// A.T. Field kırmızısı hata/uyarıyı, EVA-01 moru vurguları, EVA-01 yeşili
	// başarıyı. Saf siyah zemin üzerinde sıcak turuncu + soğuk mor kontrastı.
	// Full screenBg; opt-in only. NERV HUD paleti + köşeli border profili.
	eva: {
		name: "eva",
		presentation: "eva",
		// Demo paleti (eva-tui-demo.py): amber #FFA528, koyu amber #A06414,
		// alert kırmızı #FF2828, terminal yeşili #50FF78, dim #5A3C19.
		// Cyan tamamen kaldırıldı — NERV HUD yalnızca sıcak amber + soğuk yeşil
		// + uyarı kırmızısı taşır, saf siyah zemin üzerinde.
		toolName: "rgb(255,165,40)", // amber #FFA528
		toolTitle: "rgb(232,232,232)",
		toolTarget: "rgb(160,107,255)", // EVA-01 moru #A06BFF
		toolMeta: "rgb(160,100,20)", // koyu amber #A06414
		toolRange: "rgb(255,165,40)", // amber
		toolDiffContext: "rgb(90,60,25)", // dim #5A3C19
		toolDiffAdded: "rgb(80,255,120)", // terminal yeşili #50FF78
		toolDiffRemoved: "rgb(255,40,40)", // alert kırmızı #FF2828
		syntaxKeyword: "rgb(255,165,40)", // amber
		syntaxType: "rgb(160,107,255)", // EVA-01 moru
		syntaxNumber: "rgb(255,200,100)",
		syntaxString: "rgb(80,255,120)", // terminal yeşili
		syntaxComment: "rgb(90,60,25)", // dim
		syntaxFunction: "rgb(160,107,255)", // EVA-01 moru
		syntaxVariable: "rgb(232,232,232)",
		syntaxOperator: "rgb(200,200,200)",
		syntaxPunctuation: "rgb(160,100,20)", // koyu amber
		toolPendingBg: "rgb(40,28,16)", // loş amber zemin
		toolSuccessBg: "rgb(16,40,28)", // loş yeşil zemin
		toolErrorBg: "rgb(50,16,16)", // loş kırmızı zemin
		header: "rgb(255,165,40)", // amber
		user: WHITE,
		userBg: "rgb(28,28,28)",
		assistantBg: "rgb(18,18,18)",
		diffBg: "rgb(16,40,28)",
		assistant: "rgb(240,240,240)",
		thinking: "rgb(160,100,20)", // koyu amber
		toolRunning: "rgb(255,165,40)", // amber pulse
		toolOk: "rgb(80,255,120)", // terminal yeşili
		toolError: "rgb(255,40,40)", // alert kırmızı
		system: "rgb(160,100,20)", // koyu amber
		permission: "rgb(255,165,40)", // amber
		question: "rgb(160,107,255)", // EVA-01 moru
		prompt: WHITE,
		screenBg: "rgb(0,0,0)", // saf siyah zemin
		markdown: {
			heading: "rgb(255,165,40)", // amber başlıklar
			inlineCode: "rgb(80,255,120)", // terminal yeşili
			code: "rgb(200,200,200)",
			codeBg: "rgb(14,14,14)",
			quote: "rgb(160,100,20)", // koyu amber
			listMarker: "rgb(255,165,40)", // amber
			link: "rgb(160,107,255)", // EVA-01 moru
			border: "rgb(50,50,50)",
		},
	},
	// Eva V2: aynı NERV HUD layout'u (presentation "eva" — köşeli border, hazard
	// şeridi, Rei welcome) ama ölçülmüş kontrast düzeltmesiyle. V1'in dim amberi
	// (#A06414) saf siyah üzerinde 4.33:1, diff context tonu (#5A3C19) 2.10:1
	// kalıyordu — yani system/thinking/quote/diff-context metni AA'nın altındaydı.
	// V2 aynı NERV kimliğini korur (amber canlı durum, EVA-01 moru vurgu, terminal
	// yeşili başarı, A.T. Field kırmızısı hata) fakat her metin rolünü 4.5:1 üstüne
	// taşır, zemini saf siyahtan CRT karartısına çeker ve konuşma taraflarını
	// ölçülebilir biçimde ayırır (sıcak amber user bandı / mora çalan assistant bandı).
	"eva-v2": {
		name: "eva-v2",
		presentation: "eva",
		toolName: "rgb(255,165,40)", // amber #FFA528 — canlı durum
		toolTitle: "rgb(238,238,238)",
		toolTarget: "rgb(160,107,255)", // EVA-01 moru #A06BFF
		toolMeta: "rgb(180,118,38)", // dim amber, 5.3:1 (v1: 4.33:1)
		toolRange: "rgb(255,186,92)",
		toolDiffContext: "rgb(160,113,66)", // 4.7:1 (v1: 2.10:1)
		toolDiffAdded: "rgb(80,255,120)", // terminal yeşili #50FF78
		toolDiffRemoved: "rgb(255,64,64)", // A.T. Field kırmızısı, 5.8:1
		syntaxKeyword: "rgb(255,165,40)", // amber
		syntaxType: "rgb(160,107,255)", // EVA-01 moru
		syntaxNumber: "rgb(255,205,112)",
		syntaxString: "rgb(80,255,120)", // terminal yeşili
		syntaxComment: "rgb(160,113,66)", // dim ama okunur
		syntaxFunction: "rgb(196,148,255)", // açık EVA-01 moru
		syntaxVariable: "rgb(238,238,238)",
		syntaxOperator: "rgb(206,206,206)",
		syntaxPunctuation: "rgb(180,118,38)",
		toolPendingBg: "rgb(42,29,15)", // loş amber zemin
		toolSuccessBg: "rgb(14,42,26)", // loş yeşil zemin
		toolErrorBg: "rgb(52,14,14)", // loş kırmızı zemin
		header: "rgb(255,165,40)", // amber
		user: WHITE,
		userBg: "rgb(46,33,16)", // sıcak amber band (1.25:1 vs assistant)
		assistantBg: "rgb(12,12,16)", // mora çalan soğuk band
		diffBg: "rgb(14,42,26)",
		assistant: "rgb(240,240,240)",
		thinking: "rgb(180,118,38)", // koyu amber, okunur
		toolRunning: "rgb(255,165,40)", // amber pulse
		toolOk: "rgb(80,255,120)", // terminal yeşili
		toolError: "rgb(255,64,64)", // A.T. Field kırmızısı
		system: "rgb(180,118,38)", // koyu amber, okunur
		permission: "rgb(255,165,40)", // amber
		question: "rgb(160,107,255)", // EVA-01 moru
		prompt: WHITE,
		screenBg: "rgb(8,7,9)", // CRT karartısı: saf siyah yerine hafif zemin
		markdown: {
			heading: "rgb(255,165,40)", // amber başlıklar
			inlineCode: "rgb(80,255,120)", // terminal yeşili
			code: "rgb(206,206,206)",
			codeBg: "rgb(16,15,19)",
			quote: "rgb(180,118,38)", // koyu amber, okunur
			listMarker: "rgb(255,165,40)", // amber
			link: "rgb(160,107,255)", // EVA-01 moru
			border: "rgb(112,102,92)", // HUD çerçevesi, 3.5:1 (non-text AA)
		},
	},
	// Eva OP (序 · オープニング): aynı NERV HUD presentation'ı ("eva" — köşeli
	// border, NERV—MAGI durum satırı, SYNC göstergesi, hata batch'inde hazard
	// şeridi) ama KIRMIZI BASKIN palet. A.T. Field kırmızısı canlı durumu ve
	// vurguyu taşır, beyaz gövde metni, yeşil yalnız başarıda. Welcome kendine
	// özgü: akan NERV log crawl + WARNING bandı + beyaz model ismi.
	// eva/eva-v2'ye dokunulmadan eklendi.
	"eva-op": {
		name: "eva-op",
		presentation: "eva",
		toolName: "rgb(255,56,58)", // A.T. Field kırmızısı
		toolTitle: "rgb(242,238,238)",
		toolTarget: "rgb(160,107,255)", // EVA-01 moru — path/accent (pembe değil)
		toolMeta: "rgb(206,78,56)", // dim sıcak kırmızı metadata (pembe değil)
		toolRange: "rgb(255,56,58)",
		toolDiffContext: "rgb(150,78,74)",
		toolDiffAdded: "rgb(80,255,120)", // terminal yeşili
		toolDiffRemoved: "rgb(255,56,58)", // kırmızı
		syntaxKeyword: "rgb(255,56,58)",
		syntaxType: "rgb(160,107,255)", // EVA-01 moru
		syntaxNumber: "rgb(255,186,120)",
		syntaxString: "rgb(80,255,120)",
		syntaxComment: "rgb(150,78,74)",
		syntaxFunction: "rgb(196,148,255)", // açık EVA-01 moru
		syntaxVariable: "rgb(242,238,238)",
		syntaxOperator: "rgb(220,204,204)",
		syntaxPunctuation: "rgb(206,78,56)",
		toolPendingBg: "rgb(42,14,14)",
		toolSuccessBg: "rgb(14,42,26)",
		toolErrorBg: "rgb(58,12,12)",
		header: "rgb(255,56,58)", // NERV kırmızı başlık
		user: WHITE,
		userBg: "rgb(34,12,12)", // sıcak kırmızı-siyah user bandı
		assistantBg: "rgb(12,9,9)", // neredeyse siyah assistant bandı
		diffBg: "rgb(14,42,26)",
		assistant: "rgb(242,238,238)", // beyaz gövde
		thinking: "rgb(206,78,56)",
		toolRunning: "rgb(255,56,58)", // kırmızı pulse
		toolOk: "rgb(80,255,120)", // yeşil
		toolError: "rgb(255,56,58)", // kırmızı (hazardStripe bunu kullanır)
		system: "rgb(158,158,158)", // açık gri — sessiz ikincil metin (tool argüman/preview, tree, ·)
		permission: "rgb(255,56,58)",
		question: "rgb(160,107,255)",
		prompt: WHITE,
		screenBg: "rgb(0,0,0)", // saf siyah zemin
		markdown: {
			heading: "rgb(255,56,58)",
			inlineCode: "rgb(80,255,120)", // terminal yeşili (tek yeşil kaçış)
			code: "rgb(220,204,204)",
			codeBg: "rgb(16,10,10)",
			quote: "rgb(206,78,56)",
			listMarker: "rgb(255,56,58)",
			link: "rgb(160,107,255)",
			border: "rgb(96,44,42)", // kırmızımsı HUD çerçevesi
		},
	},
	// Pikachu: elektrik sarisi canli durumu tasir, yanak kirmizisi hata ve
	// vurguyu, kulak kahvesi ikincil tonu. Koyu sicak zemin uzerinde parlak
	// sari ve tokat gibi kirmizi kontrast. Full screenBg, opt-in only.
	// Sari yuksek voltaj, kirmizi yanak, kahve kulak ucu. Border profili
	// yuvarlak kalir, kimlik surpriz satirinda ve welcome animasyonunda.
	pikachu: {
		name: "pikachu",
		presentation: "pikachu",
		toolName: "rgb(255,203,5)", // volt yellow
		toolTitle: "rgb(240,230,200)",
		toolTarget: "rgb(255,180,80)", // warm ear brown, paths pop
		toolMeta: "rgb(170,170,170)", // muted grey — command output reads neutral
		toolRange: "rgb(255,230,100)", // pale spark
		toolDiffContext: "rgb(120,100,60)",
		toolDiffAdded: "rgb(140,255,140)", // fresh green
		toolDiffRemoved: "rgb(255,90,90)", // cheek red
		syntaxKeyword: "rgb(255,203,5)", // volt yellow
		syntaxType: "rgb(255,190,90)", // ear brown light
		syntaxNumber: "rgb(255,235,160)",
		syntaxString: "rgb(140,255,140)", // fresh green
		syntaxComment: "rgb(120,100,60)", // dim
		syntaxFunction: "rgb(255,170,60)", // deep volt
		syntaxVariable: "rgb(245,238,220)",
		syntaxOperator: "rgb(220,205,170)",
		syntaxPunctuation: "rgb(150,120,60)",
		toolPendingBg: "rgb(44,36,16)", // dim volt ground
		toolSuccessBg: "rgb(24,44,24)", // dim green ground
		toolErrorBg: "rgb(56,20,20)", // dim cheek ground
		header: "rgb(255,203,5)", // volt yellow
		user: WHITE,
		userBg: "rgb(34,28,16)",
		assistantBg: "rgb(24,20,12)",
		diffBg: "rgb(20,44,28)",
		assistant: "rgb(245,238,220)", // warm paper white
		thinking: "rgb(150,120,60)", // dim brown
		toolRunning: "rgb(255,203,5)", // yellow pulse
		toolOk: "rgb(140,230,120)", // fresh green
		toolError: "rgb(255,70,70)", // cheek red
		system: "rgb(150,120,60)", // dim brown
		permission: "rgb(255,170,40)", // deep volt
		question: "rgb(120,200,255)", // thunder blue
		prompt: WHITE,
		screenBg: "rgb(16,12,6)", // warm near black
		markdown: {
			heading: "rgb(255,203,5)", // volt headings
			inlineCode: "rgb(255,220,90)", // pale spark
			code: "rgb(235,225,195)",
			codeBg: "rgb(22,17,9)",
			quote: "rgb(150,120,60)", // dim brown
			listMarker: "rgb(255,203,5)", // volt
			link: "rgb(120,200,255)", // thunder blue
			border: "rgb(80,64,32)",
		},
	},
	aurora: {
		// Terminal-native neutral styling, matching the CLI reference's default
		// foreground and dim metadata, with a pastel syntax palette for code.
		name: "aurora",
		presentation: "graphite",
		header: "ansi:default",
		user: "ansi:default",
		userBg: "rgb(30,30,30)",
		assistant: "rgb(118,230,208)",
		assistantBg: "ansi:default",
		thinking: "rgb(220,205,150)",
		system: "ansi:dim",
		prompt: "ansi:default",
		permission: "ansi:yellow",
		question: "ansi:cyan",
		toolRunning: "rgb(122,222,190)",
		toolOk: "ansi:green",
		toolError: "ansi:red",
		toolName: "rgb(235,182,96)",
		toolTitle: "rgb(216,216,216)",
		toolTarget: "rgb(130,216,196)",
		toolMeta: "ansi:dim",
		toolRange: "ansi:dim",
		toolDiffContext: "ansi:dim",
		toolDiffAdded: "ansi:green",
		toolDiffRemoved: "ansi:red",
		syntaxKeyword: "rgb(203,166,247)",
		syntaxType: "rgb(249,226,175)",
		syntaxNumber: "rgb(250,179,135)",
		syntaxString: "rgb(167,226,164)",
		syntaxComment: "rgb(147,155,142)",
		syntaxFunction: "rgb(137,179,247)",
		syntaxVariable: "rgb(205,214,243)",
		syntaxOperator: "rgb(149,224,213)",
		syntaxPunctuation: "rgb(235,162,173)",
		diffBg: "ansi:default",
		diffAddBg: "rgb(16,40,26)",
		diffAddFg: "ansi:green",
		diffRemoveBg: "rgb(58,24,26)",
		markdown: {
			heading: "ansi:default",
			inlineCode: "ansi:cyan",
			code: "rgb(205,214,243)",
			codeBg: "ansi:default",
			quote: "ansi:green",
			listMarker: "ansi:default",
			link: "ansi:cyan",
			border: "ansi:dim",
		},
	},
	"aurora-v2": {
		// High-contrast variant. Aurora v1 stays untouched.
		name: "aurora-v2",
		presentation: "graphite",
		header: "rgb(196,214,255)",
		user: "rgb(235,238,244)",
		userBg: "rgb(15,17,22)",
		assistant: "rgb(214,218,226)",
		assistantBg: "rgb(15,17,22)",
		thinking: "rgb(241,166,78)",
		system: "rgb(132,137,148)",
		prompt: "rgb(235,238,244)",
		permission: "rgb(232,203,163)", // soft beige ("açık sarı bej"); recap lines
		question: "rgb(102,204,255)",
		activityNarration: "rgb(241,166,78)",
		toolRunning: "rgb(241,166,78)",
		toolOk: "rgb(180,255,55)",
		toolError: "rgb(255,105,120)",
		toolName: "rgb(241,166,78)",
		toolTitle: "rgb(214,218,226)",
		toolTarget: "rgb(102,204,255)",
		toolMeta: "rgb(132,137,148)",
		toolRange: "rgb(255,220,95)",
		toolDiffContext: "rgb(132,137,148)",
		toolDiffAdded: "rgb(180,255,55)",
		toolDiffRemoved: "rgb(255,120,135)",
		syntaxKeyword: "rgb(102,204,255)",
		syntaxType: "rgb(180,255,55)",
		syntaxNumber: "rgb(255,220,95)",
		syntaxString: "rgb(180,255,55)",
		syntaxComment: "rgb(112,118,130)",
		syntaxFunction: "rgb(180,255,55)",
		syntaxVariable: "rgb(102,204,255)",
		syntaxOperator: "rgb(236,239,245)",
		syntaxPunctuation: "rgb(190,196,208)",
		diffBg: "rgb(8,8,105)",
		diffAddBg: "rgb(8,8,105)",
		diffAddFg: "rgb(180,255,55)",
		diffRemoveBg: "rgb(45,15,55)",
		screenBg: "rgb(15,17,22)",
		markdown: {
			heading: "rgb(236,239,245)",
			inlineCode: "rgb(180,255,55)",
			code: "rgb(214,218,226)",
			codeBg: "rgb(8,8,105)",
			quote: "rgb(132,137,148)",
			listMarker: "rgb(180,255,55)",
			link: "rgb(102,204,255)",
			border: "rgb(70,74,86)",
		},
	},
	terminal: {
		// Terminal-native neutral styling: ANSI default foreground and dim
		// metadata, with a pastel syntax palette for code. Aurora's palette
		// stays untouched; this is its terminal-native twin.
		name: "terminal",
		presentation: "graphite",
		header: "ansi:default",
		user: "ansi:default",
		userBg: "rgb(30,30,30)",
		assistant: "ansi:default",
		assistantBg: "ansi:default",
		thinking: "ansi:dim",
		system: "ansi:dim",
		prompt: "ansi:default",
		permission: "ansi:yellow",
		question: "ansi:cyan",
		toolRunning: "ansi:cyan",
		toolOk: "ansi:green",
		toolError: "ansi:red",
		toolName: "ansi:default",
		toolTitle: "ansi:default",
		toolTarget: "ansi:cyan",
		toolMeta: "ansi:dim",
		toolRange: "ansi:dim",
		toolDiffContext: "ansi:dim",
		toolDiffAdded: "ansi:green",
		toolDiffRemoved: "ansi:red",
		syntaxKeyword: "rgb(203,166,247)",
		syntaxType: "rgb(249,226,175)",
		syntaxNumber: "rgb(250,179,135)",
		syntaxString: "rgb(167,226,164)",
		syntaxComment: "rgb(147,155,142)",
		syntaxFunction: "rgb(137,179,247)",
		syntaxVariable: "rgb(205,214,243)",
		syntaxOperator: "rgb(149,224,213)",
		syntaxPunctuation: "rgb(235,162,173)",
		diffBg: "ansi:default",
		diffAddBg: "rgb(16,40,26)",
		diffAddFg: "ansi:green",
		diffRemoveBg: "rgb(58,24,26)",
		markdown: {
			heading: "ansi:default",
			inlineCode: "ansi:cyan",
			code: "rgb(205,214,243)",
			codeBg: "ansi:default",
			quote: "ansi:dim",
			listMarker: "ansi:default",
			link: "ansi:cyan",
			border: "ansi:dim",
		},
	},
};

/** Optional Signature TUI: ZCode-inspired *rhythm*, not a copied theme.
 * Keeps the existing graphite/default theme intact; selection is opt-in.
 * One cool/neutral hierarchy: bright action, quiet metadata, legible code and
 * three truthful tool states. */
THEMES.signature = {
    ...THEMES.graphite!,
    name:"signature",
    header:"rgb(232,234,239)",
    user:"rgb(245,246,248)",
    userBg:"rgb(33,35,40)",
    assistant:"rgb(231,233,237)",
    assistantBg:"rgb(17,19,23)",
    screenBg:"rgb(12,14,18)",
    thinking:"rgb(148,155,166)",
    toolRunning:"rgb(190,202,218)",
    toolOk:"rgb(156,187,173)",
    toolError:"rgb(227,139,143)",
    toolName:"rgb(220,224,230)",
    toolTitle:"rgb(230,233,238)",
    toolTarget:"rgb(179,194,207)",
    toolMeta:"rgb(141,147,158)",
    toolRange:"rgb(178,191,205)",
    toolDiffContext:"rgb(146,153,165)",
    toolDiffAdded:"rgb(159,201,178)",
    toolDiffRemoved:"rgb(237,155,159)",
    toolPendingBg:"rgb(28,31,38)",
    toolSuccessBg:"rgb(27,36,34)",
    toolErrorBg:"rgb(45,28,34)",
    system:"rgb(140,147,158)",
    permission:"rgb(211,217,226)",
    question:"rgb(200,212,224)",
    prompt:"rgb(242,244,248)",
    activityNarration:"rgb(185,190,201)",
    diffBg:"rgb(24,34,31)",
    diffAddBg:"rgb(24,37,31)",
    diffRemoveBg:"rgb(41,28,32)",
    diffAddFg:"rgb(164,209,182)",
    markdown:{
      ...THEMES.graphite!.markdown,
      heading:"rgb(232,234,239)",
      inlineCode:"rgb(191,206,225)",
      code:"rgb(203,208,216)",
      codeBg:"rgb(28,31,37)",
      quote:"rgb(154,161,172)",
      listMarker:"rgb(188,199,213)",
      link:"rgb(191,206,225)",
      border:"rgb(66,72,83)",
    },
};

/** Zenith: high-contrast dark palette with calm modern typography, pastel syntax,
 * warm peach accents, and clean unboxed rhythm. */
THEMES.magi = {
    ...THEMES.graphite!,
    name: "magi",
    presentation: "eva",
    header: "rgb(245,184,65)",
    user: "rgb(236,238,244)",
    userBg: "rgb(25,29,40)",
    assistant: "rgb(236,238,244)",
    assistantBg: "rgb(16,18,24)",
    screenBg: "rgb(16,18,24)",
    thinking: "rgb(124,132,153)",
    toolRunning: "rgb(245,184,65)",
    toolOk: "rgb(113,230,155)",
    toolError: "rgb(255,107,107)",
    toolName: "rgb(183,148,246)",
    toolTitle: "rgb(203,208,220)",
    toolTarget: "rgb(86,212,221)",
    toolMeta: "rgb(124,132,153)",
    toolRange: "rgb(245,184,65)",
    toolDiffContext: "rgb(124,132,153)",
    toolDiffAdded: "rgb(113,230,155)",
    toolDiffRemoved: "rgb(255,107,107)",
    syntaxKeyword: "rgb(255,107,107)",
    syntaxType: "rgb(245,184,65)",
    syntaxNumber: "rgb(250,178,131)",
    syntaxString: "rgb(113,230,155)",
    syntaxComment: "rgb(124,132,153)",
    syntaxFunction: "rgb(183,148,246)",
    syntaxVariable: "rgb(86,212,221)",
    syntaxOperator: "rgb(255,148,102)",
    syntaxPunctuation: "rgb(203,208,220)",
    system: "rgb(112,119,138)",
    permission: "rgb(245,184,65)",
    question: "rgb(86,212,221)",
    prompt: "rgb(245,184,65)",
    toolPendingBg: "rgb(25,29,40)",
    toolSuccessBg: "rgb(18,44,31)",
    toolErrorBg: "rgb(54,20,26)",
    diffBg: "rgb(25,29,40)",
    diffAddBg: "rgb(18,44,31)",
    diffRemoveBg: "rgb(54,20,26)",
    diffAddFg: "rgb(113,230,155)",
    markdown: {
        ...THEMES.graphite!.markdown,
        heading: "rgb(245,184,65)",
        inlineCode: "rgb(86,212,221)",
        code: "rgb(218,222,232)",
        codeBg: "rgb(25,29,40)",
        quote: "rgb(124,132,153)",
        listMarker: "rgb(245,184,65)",
    },
};

THEMES.zenith = {
    ...THEMES.graphite!,
    name: "zenith",
    presentation: "graphite",
    header: "rgb(88,166,255)",
    user: "rgb(240,246,252)",
    userBg: "rgb(22,27,34)",
    assistant: "rgb(240,246,252)",
    assistantBg: "rgb(13,17,23)",
    screenBg: "rgb(13,17,23)",
    thinking: "rgb(139,148,158)",
    toolRunning: "rgb(88,166,255)",
    toolOk: "rgb(126,231,135)",
    toolError: "rgb(248,81,73)",
    toolName: "rgb(121,192,255)",
    toolTitle: "rgb(201,209,217)",
    toolTarget: "rgb(250,178,131)",
    toolMeta: "rgb(139,148,158)",
    toolRange: "rgb(121,192,255)",
    toolDiffContext: "rgb(139,148,158)",
    toolDiffAdded: "rgb(126,231,135)",
    toolDiffRemoved: "rgb(248,81,73)",
    syntaxKeyword: "rgb(255,123,114)",
    syntaxType: "rgb(121,192,255)",
    syntaxNumber: "rgb(121,192,255)",
    syntaxString: "rgb(165,214,255)",
    syntaxComment: "rgb(139,148,158)",
    syntaxFunction: "rgb(210,168,255)",
    syntaxVariable: "rgb(255,166,87)",
    syntaxOperator: "rgb(255,123,114)",
    syntaxPunctuation: "rgb(201,209,217)",
    system: "rgb(110,118,129)",
    permission: "rgb(245,167,66)",
    question: "rgb(88,166,255)",
    prompt: "rgb(240,246,252)",
    toolPendingBg: "rgb(22,27,34)",
    toolSuccessBg: "rgb(18,48,29)",
    toolErrorBg: "rgb(55,20,24)",
    diffBg: "rgb(22,27,34)",
    diffAddBg: "rgb(18,48,29)",
    diffRemoveBg: "rgb(55,20,24)",
    diffAddFg: "rgb(126,231,135)",
    markdown: {
        ...THEMES.graphite!.markdown,
        heading: "rgb(240,246,252)",
        inlineCode: "rgb(121,192,255)",
        code: "rgb(201,209,217)",
        codeBg: "rgb(22,27,34)",
        quote: "rgb(139,148,158)",
        listMarker: "rgb(250,178,131)",
        link: "rgb(88,166,255)",
        border: "rgb(48,54,61)",
    },
};

/** Ozgun: Nakata's flagship authentic dark palette. Zero imitation: deep space
 * anthracite canvas, amber-gold brand warmth, cobalt live pulse, emerald verification,
 * and surgical syntax readability on the native 3-row unboxed composer. */
THEMES.ozgun = {
    ...THEMES.graphite!,
    name: "ozgun",
    presentation: "graphite",
    header: "rgb(226,168,74)",
    user: "rgb(245,247,250)",
    userBg: "rgb(22,25,34)",
    assistant: "rgb(234,236,240)",
    assistantBg: "rgb(14,16,21)",
    screenBg: "rgb(14,16,21)",
    thinking: "rgb(132,141,156)",
    toolRunning: "rgb(56,189,248)",
    toolOk: "rgb(52,211,153)",
    toolError: "rgb(248,113,113)",
    toolName: "rgb(203,213,225)",
    toolTitle: "rgb(226,232,240)",
    toolTarget: "rgb(45,212,191)",
    toolMeta: "rgb(132,141,156)",
    toolRange: "rgb(251,191,36)",
    toolDiffContext: "rgb(132,141,156)",
    toolDiffAdded: "rgb(52,211,153)",
    toolDiffRemoved: "rgb(248,113,113)",
    syntaxKeyword: "rgb(192,132,252)",
    syntaxType: "rgb(125,211,252)",
    syntaxNumber: "rgb(251,146,60)",
    syntaxString: "rgb(167,243,208)",
    syntaxComment: "rgb(110,118,135)",
    syntaxFunction: "rgb(251,191,36)",
    syntaxVariable: "rgb(226,232,240)",
    syntaxOperator: "rgb(148,163,184)",
    syntaxPunctuation: "rgb(148,163,184)",
    system: "rgb(110,118,135)",
    permission: "rgb(226,168,74)",
    question: "rgb(56,189,248)",
    prompt: "rgb(245,247,250)",
    toolPendingBg: "rgb(22,25,34)",
    toolSuccessBg: "rgb(19,44,30)",
    toolErrorBg: "rgb(56,22,27)",
    diffBg: "rgb(22,25,34)",
    diffAddBg: "rgb(19,44,30)",
    diffRemoveBg: "rgb(56,22,27)",
    diffAddFg: "rgb(74,222,128)",
    markdown: {
        ...THEMES.graphite!.markdown,
        heading: "rgb(245,247,250)",
        inlineCode: "rgb(56,189,248)",
        code: "rgb(226,232,240)",
        codeBg: "rgb(19,22,31)",
        quote: "rgb(148,163,184)",
        listMarker: "rgb(226,168,74)",
        link: "rgb(56,189,248)",
        border: "rgb(39,44,56)",
    },
};

/** Titanium Monolith: Nakata flagship engineering aesthetic. Deep carbon obsidian
 * canvas, polished titanium silver header, crisp pearl white typography, pure white
 * live pulse, surgical emerald verification, and unboxed native 3-row composer. */
THEMES.titanium = {
    ...THEMES.graphite!,
    name: "titanium",
    presentation: "graphite",
    screenBg: "rgb(12,13,16)",
    userBg: "rgb(24,26,32)",
    assistantBg: "rgb(12,13,16)",
    header: "rgb(226,232,240)",
    user: "rgb(248,250,252)",
    assistant: "rgb(241,245,249)",
    thinking: "rgb(148,163,184)",
    toolRunning: "rgb(255,255,255)",
    toolOk: "rgb(52,211,153)",
    toolError: "rgb(248,113,113)",
    toolName: "rgb(226,232,240)",
    toolTitle: "rgb(203,213,225)",
    toolTarget: "rgb(226,232,240)",
    toolMeta: "rgb(148,163,184)",
    toolRange: "rgb(226,232,240)",
    toolDiffContext: "rgb(148,163,184)",
    toolDiffAdded: "rgb(52,211,153)",
    toolDiffRemoved: "rgb(248,113,113)",
    syntaxKeyword: "rgb(192,132,252)",
    syntaxType: "rgb(147,197,253)",
    syntaxNumber: "rgb(226,232,240)",
    syntaxString: "rgb(167,243,208)",
    syntaxComment: "rgb(100,116,139)",
    syntaxFunction: "rgb(248,250,252)",
    syntaxVariable: "rgb(226,232,240)",
    syntaxOperator: "rgb(148,163,184)",
    syntaxPunctuation: "rgb(148,163,184)",
    system: "rgb(148,163,184)",
    permission: "rgb(226,232,240)",
    question: "rgb(226,232,240)",
    prompt: "rgb(248,250,252)",
    toolPendingBg: "rgb(24,26,32)",
    toolSuccessBg: "rgb(19,44,30)",
    toolErrorBg: "rgb(56,22,27)",
    diffBg: "rgb(24,26,32)",
    diffAddBg: "rgb(19,44,30)",
    diffRemoveBg: "rgb(56,22,27)",
    diffAddFg: "rgb(52,211,153)",
    markdown: {
        ...THEMES.graphite!.markdown,
        heading: "rgb(248,250,252)",
        inlineCode: "rgb(226,232,240)",
        code: "rgb(226,232,240)",
        codeBg: "rgb(24,26,32)",
        quote: "rgb(148,163,184)",
        listMarker: "rgb(226,232,240)",
        link: "rgb(226,232,240)",
        border: "rgb(51,55,65)",
    },
};

// Precision Ledger (013): multi-surface elevation + warm amber user rail +
// teal path targets + recessed tool/footer strips over deep obsidian-navy.
THEMES.ledger = {
	name: "ledger",
	presentation: "ledger",
	header: "rgb(226,168,74)",
	user: "rgb(243,246,252)",
	userBg: "rgb(25,29,40)",
	assistantBg: "rgb(17,20,28)",
	diffBg: "rgb(9,11,15)",
	assistant: "rgb(231,235,245)",
	thinking: "rgb(138,147,168)",
	toolRunning: "rgb(86,182,246)",
	toolOk: "rgb(74,222,128)",
	toolError: "rgb(248,113,113)",
	toolName: "rgb(203,213,225)",
	toolTitle: "rgb(231,235,245)",
	toolTarget: "rgb(62,207,184)",
	toolDiffContext: "rgb(138,147,168)",
	toolDiffAdded: "rgb(74,222,128)",
	toolDiffRemoved: "rgb(248,113,113)",
	syntaxKeyword: "rgb(192,132,252)",
	syntaxType: "rgb(86,182,246)",
	syntaxNumber: "rgb(251,191,36)",
	syntaxString: "rgb(110,231,183)",
	syntaxComment: "rgb(107,114,128)",
	syntaxFunction: "rgb(226,168,74)",
	syntaxVariable: "rgb(231,235,245)",
	syntaxOperator: "rgb(148,163,184)",
	syntaxPunctuation: "rgb(148,163,184)",
	toolMeta: "rgb(107,114,128)",
	toolRange: "rgb(226,168,74)",
	toolPendingBg: "rgb(14,18,28)",
	toolSuccessBg: "rgb(16,38,26)",
	toolErrorBg: "rgb(54,20,25)",
	system: "rgb(107,114,128)",
	permission: "rgb(226,168,74)",
	question: "rgb(86,182,246)",
	prompt: "rgb(243,246,252)",
	markdown: {
		heading: "rgb(243,246,252)",
		inlineCode: "rgb(86,182,246)",
		code: "rgb(226,232,240)",
		codeBg: "rgb(9,11,15)",
		quote: "rgb(138,147,168)",
		listMarker: "rgb(226,168,74)",
		link: "rgb(62,207,184)",
		border: "rgb(34,39,54)",
	},
	screenBg: "rgb(14,16,21)",
	headerBg: "rgb(9,11,15)",
	footerBg: "rgb(8,9,13)",
	surfaceBg: "rgb(23,27,38)",
	recessedBg: "rgb(9,11,15)",
	hairline: "rgb(34,39,54)",
	userRail: "rgb(226,168,74)",
	pillBg: "rgb(20,24,34)",
	composerHint: "rgb(107,114,128)",
	diffAddBg: "rgb(16,38,26)",
	diffRemoveBg: "rgb(54,20,25)",
	diffAddFg: "rgb(74,222,128)",
};


THEMES["ledger-emerald"] = {
	...THEMES.ledger,
	name: "ledger-emerald",
	presentation: "ledger",
	header: "rgb(52,211,153)",
	user: "rgb(238,248,243)",
	userBg: "rgb(18,30,25)",
	assistantBg: "rgb(13,21,18)",
	diffBg: "rgb(7,12,10)",
	assistant: "rgb(222,238,230)",
	thinking: "rgb(122,150,138)",
	toolRunning: "rgb(52,211,153)",
	toolOk: "rgb(74,222,128)",
	toolError: "rgb(248,113,113)",
	toolName: "rgb(167,243,208)",
	toolTitle: "rgb(222,238,230)",
	toolTarget: "rgb(110,231,183)",
	toolRange: "rgb(251,191,36)",
	permission: "rgb(52,211,153)",
	question: "rgb(110,231,183)",
	prompt: "rgb(238,248,243)",
	markdown: {
		...THEMES.ledger.markdown,
		heading: "rgb(238,248,243)",
		inlineCode: "rgb(110,231,183)",
		codeBg: "rgb(7,12,10)",
		listMarker: "rgb(52,211,153)",
		link: "rgb(110,231,183)",
		border: "rgb(26,44,36)",
	},
	screenBg: "rgb(10,15,13)",
	headerBg: "rgb(6,10,9)",
	footerBg: "rgb(5,8,7)",
	surfaceBg: "rgb(17,26,22)",
	recessedBg: "rgb(7,12,10)",
	hairline: "rgb(26,44,36)",
	userRail: "rgb(52,211,153)",
	pillBg: "rgb(14,22,19)",
	composerHint: "rgb(96,125,113)",
};



THEMES.zen = {
	// 017 · Editorial Zen: zero-noise matte charcoal page with a 10-col left
	// typographic margin (YOU / TOOL / NAKATA / PROMPT) and no background boxes.
	name: "zen",
	presentation: "zen",
	header: "rgb(244,244,245)",
	user: "rgb(250,250,250)",
	userBg: "rgb(16,17,20)",
	assistantBg: "rgb(16,17,20)",
	diffBg: "rgb(14,26,20)",
	diffAddBg: "rgb(16,38,26)",
	diffRemoveBg: "rgb(48,20,22)",
	diffAddFg: "rgb(74,222,128)",
	assistant: "rgb(228,228,231)",
	thinking: "rgb(113,113,122)",
	toolRunning: "rgb(56,189,248)",
	toolOk: "rgb(74,222,128)",
	toolError: "rgb(248,113,113)",
	toolName: "rgb(212,212,216)",
	toolTitle: "rgb(212,212,216)",
	toolTarget: "rgb(161,161,170)",
	toolDiffContext: "rgb(113,113,122)",
	toolDiffAdded: "rgb(74,222,128)",
	toolDiffRemoved: "rgb(248,113,113)",
	syntaxKeyword: "rgb(192,132,252)",
	syntaxType: "rgb(56,189,248)",
	syntaxNumber: "rgb(234,179,8)",
	syntaxString: "rgb(110,231,183)",
	syntaxComment: "rgb(113,113,122)",
	syntaxFunction: "rgb(250,204,21)",
	syntaxVariable: "rgb(228,228,231)",
	syntaxOperator: "rgb(161,161,170)",
	syntaxPunctuation: "rgb(161,161,170)",
	toolMeta: "rgb(113,113,122)",
	toolRange: "rgb(234,179,8)",
	toolPendingBg: "rgb(20,22,27)",
	toolSuccessBg: "rgb(16,34,24)",
	toolErrorBg: "rgb(46,20,22)",
	system: "rgb(113,113,122)",
	permission: "rgb(234,179,8)",
	question: "rgb(56,189,248)",
	prompt: "rgb(250,250,250)",
	markdown: {
		heading: "rgb(250,250,250)",
		inlineCode: "rgb(56,189,248)",
		code: "rgb(212,212,216)",
		codeBg: "rgb(12,13,16)",
		quote: "rgb(113,113,122)",
		listMarker: "rgb(234,179,8)",
		link: "rgb(56,189,248)",
		border: "rgb(34,36,42)",
	},
	screenBg: "rgb(16,17,20)",
	headerBg: "rgb(16,17,20)",
	footerBg: "rgb(16,17,20)",
	surfaceBg: "rgb(16,17,20)",
	recessedBg: "rgb(16,17,20)",
	hairline: "rgb(34,36,42)",
	userRail: "rgb(234,179,8)",
	pillBg: "rgb(24,26,31)",
	composerHint: "rgb(82,82,91)",
};


THEMES.studio = {
	// 016 · Framed Studio Cards: floating rounded cards (`╭─ USER ─╮`,
	// `╭─ TOOL ─╮`, `╭─ NAKATA ─╮`, `╭─ PROMPT ─╮`) on a deep indigo studio canvas.
	name: "studio",
	presentation: "studio",
	header: "rgb(167,139,250)",
	user: "rgb(248,250,252)",
	userBg: "rgb(21,25,38)",
	assistantBg: "rgb(19,23,34)",
	diffBg: "rgb(14,28,22)",
	diffAddBg: "rgb(16,38,26)",
	diffRemoveBg: "rgb(52,20,26)",
	diffAddFg: "rgb(52,211,153)",
	assistant: "rgb(226,232,240)",
	thinking: "rgb(148,163,184)",
	toolRunning: "rgb(96,165,250)",
	toolOk: "rgb(52,211,153)",
	toolError: "rgb(248,113,113)",
	toolName: "rgb(196,181,253)",
	toolTitle: "rgb(226,232,240)",
	toolTarget: "rgb(56,189,248)",
	toolDiffContext: "rgb(148,163,184)",
	toolDiffAdded: "rgb(52,211,153)",
	toolDiffRemoved: "rgb(248,113,113)",
	syntaxKeyword: "rgb(192,132,252)",
	syntaxType: "rgb(56,189,248)",
	syntaxNumber: "rgb(251,191,36)",
	syntaxString: "rgb(110,231,183)",
	syntaxComment: "rgb(100,116,139)",
	syntaxFunction: "rgb(167,139,250)",
	syntaxVariable: "rgb(226,232,240)",
	syntaxOperator: "rgb(148,163,184)",
	syntaxPunctuation: "rgb(148,163,184)",
	toolMeta: "rgb(100,116,139)",
	toolRange: "rgb(167,139,250)",
	toolPendingBg: "rgb(20,24,38)",
	toolSuccessBg: "rgb(16,36,28)",
	toolErrorBg: "rgb(52,20,28)",
	system: "rgb(100,116,139)",
	permission: "rgb(167,139,250)",
	question: "rgb(56,189,248)",
	prompt: "rgb(167,139,250)",
	markdown: {
		heading: "rgb(248,250,252)",
		inlineCode: "rgb(196,181,253)",
		code: "rgb(226,232,240)",
		codeBg: "rgb(11,13,20)",
		quote: "rgb(148,163,184)",
		listMarker: "rgb(167,139,250)",
		link: "rgb(56,189,248)",
		border: "rgb(46,54,79)",
	},
	screenBg: "rgb(13,15,23)",
	headerBg: "rgb(10,12,19)",
	footerBg: "rgb(10,12,19)",
	surfaceBg: "rgb(24,27,41)",
	recessedBg: "rgb(16,19,29)",
	hairline: "rgb(46,54,79)",
	userRail: "rgb(167,139,250)",
	pillBg: "rgb(23,28,44)",
	composerHint: "rgb(100,116,139)",
};


THEMES.monolith = {
	...THEMES.titanium,
	name: "monolith",
};

// Per-line diff band tints. Chosen to clear every canvas in the family
// (near-black rgb(16,16,16) slate up to loom's bluish rgb(12,14,26)) while
// staying far below the fg colours (toolOk/toolError) painted on top.
const DIFF_ADD_BG_FALLBACK = "rgb(16,40,26)";
const DIFF_REMOVE_BG_FALLBACK = "rgb(58,24,26)";
// Bright green for added diff lines, chosen to read as a strong "added" signal
// on every dark canvas in the family; onyx overrides it to its colour-blind-safe
// blue.
const DIFF_ADD_FG_FALLBACK = "rgb(80,250,123)";

/** Background tint behind added (+) diff lines. */
export function diffAddBg(t: Theme): string {
	return t.diffAddBg ?? DIFF_ADD_BG_FALLBACK;
}

/** Foreground for added (+) diff lines: vivid green unless a theme overrides. */
export function diffAddFg(t: Theme): string {
	return t.diffAddFg ?? DIFF_ADD_FG_FALLBACK;
}

/** Background tint behind removed (-) diff lines. */
export function diffRemoveBg(t: Theme): string {
	return t.diffRemoveBg ?? DIFF_REMOVE_BG_FALLBACK;
}

// Light mode, zcode-style: warm paper ground, near-black body text, the same
// warm-gold brand accent as graphite so the two defaults feel like siblings.
THEMES.light = {
	name: "light",
	presentation: "graphite",
		header: "rgb(150,90,10)", // dark amber brand accent — readable on paper
		user: "rgb(30,30,30)",
		userBg: "rgb(238,236,230)", // warm paper band
		assistantBg: "rgb(250,249,245)", // slightly lighter paper for model output
		diffBg: "rgb(220,238,224)",
		diffAddBg: "rgb(220,238,224)",
		diffRemoveBg: "rgb(244,222,222)",
		diffAddFg: "rgb(20,110,50)",
		assistant: "rgb(30,30,30)", // near-black body text
		thinking: "rgb(120,118,112)",
		toolRunning: "rgb(0,90,200)",
		toolOk: "rgb(20,120,60)",
		toolError: "rgb(190,40,40)",
		toolName: "rgb(150,90,10)",
		toolTitle: "rgb(70,70,70)",
		toolTarget: "rgb(0,110,120)",
		toolMeta: "rgb(120,118,112)",
		toolRange: "rgb(180,110,0)",
		toolDiffContext: "rgb(120,118,112)",
		toolDiffAdded: "rgb(20,110,50)",
		toolDiffRemoved: "rgb(170,40,40)",
		// highlight.js light-palette tones (quietlight.json syntax*).
		syntaxKeyword: "rgb(0,0,180)",
		syntaxType: "rgb(60,110,20)",
		syntaxNumber: "rgb(9,134,88)",
		syntaxString: "rgb(163,21,21)",
		syntaxComment: "rgb(153,153,136)",
		syntaxFunction: "rgb(121,94,32)",
		syntaxVariable: "rgb(0,80,160)",
		syntaxOperator: "rgb(102,102,102)",
		syntaxPunctuation: "rgb(102,102,102)",
		toolPendingBg: "rgb(232,232,240)",
		toolSuccessBg: "rgb(226,240,228)",
		toolErrorBg: "rgb(246,228,228)",
		system: "rgb(120,118,112)",
		permission: "rgb(150,90,10)",
		question: "rgb(0,90,200)",
		prompt: "rgb(30,30,30)",
		screenBg: "rgb(250,249,245)",
		markdown: {
			heading: "rgb(150,90,10)",
			inlineCode: "rgb(110,50,160)",
			code: "rgb(60,60,60)",
			codeBg: "rgb(240,238,232)",
			quote: "rgb(130,128,122)",
			listMarker: "ansi:blue",
			link: "rgb(110,50,160)",
			border: "rgb(180,178,172)",
	},
};

export function themeNames(): string[] {
	return [
		"ledger",
		"studio",
		"zen",
		"graphite",
		"ledger-emerald",
		"titanium",
        "monolith",
        "signature",
        "ozgun",
        "zenith",
        "magi",
		"cobalt",
		"amethyst",
		"amber",
		"phosphor",
		"synthwave",
		"abyss",
		"ember",
		"sakura",
		"svelka",
		"cyan-lab",
		"sailor",
		"slate",
		"forging",
		"waving",
		"loom",
		"lava",
		"onyx",
		"obsidian",
		"mint",
		"eva",
		"eva-v2",
		"eva-op",
		"pikachu",
		"aurora",
		"aurora-v2",
		"terminal",
		"light",
	];
}

/** Convert a theme rgb(...) or ansi:* string to an ANSI SGR escape sequence.
 *  Returns "" for unrecognised inputs so callers can safely append. */
export function colorToAnsi(color: string, bg: boolean = false): string {
	if (color === "ansi:default") return bg ? "\x1b[49m" : "\x1b[39m";
	if (color === "ansi:dim") return bg ? "\x1b[49m" : "\x1b[2m";
	const rgb = color.match(/^rgb\((\d{1,3}),\s*(\d{1,3}),\s*(\d{1,3})\)$/);
	if (rgb) {
		const m = bg ? 48 : 38;
		return `\x1b[${m};2;${rgb[1]};${rgb[2]};${rgb[3]}m`;
	}
	// Hex #rrggbb (and #rgb shorthand) — the workbench panels use hex colours;
	// without this they rendered with NO colour at all (colorToAnsi returned "").
	const hex = color.match(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/);
	if (hex) {
		const h = hex[1]!;
		const full = h.length === 3 ? h.split("").map((c) => c + c).join("") : h;
		const r = parseInt(full.slice(0, 2), 16);
		const g = parseInt(full.slice(2, 4), 16);
		const b = parseInt(full.slice(4, 6), 16);
		const m = bg ? 48 : 38;
		return `\x1b[${m};2;${r};${g};${b}m`;
	}
	const ansi16: Record<string, number> = {
		black: 30,
		red: 31,
		green: 32,
		yellow: 33,
		blue: 34,
		magenta: 35,
		cyan: 36,
		white: 37,
		blackBright: 90,
		redBright: 91,
		greenBright: 92,
		yellowBright: 93,
		blueBright: 94,
		magentaBright: 95,
		cyanBright: 96,
		whiteBright: 97,
	};
	const m = color.match(/^ansi:(.+)$/);
	if (m && ansi16[m[1]] !== undefined) {
		return `\x1b[${ansi16[m[1]] + (bg ? 10 : 0)}m`;
	}
	return "";
}

// Themes renamed across redesigns (latest: the mineral family). A saved preference
// under an old name follows the rename instead of silently resetting to the
// default. Only genuine renames belong here; truly removed themes (dracula,
// solarized, ...) have no equivalent and correctly fall back to graphite.
const THEME_ALIASES: Record<string, string> = {
	default: "ledger",
	"studio-cards": "studio",
	cards: "studio",
	midnight: "graphite",
	mono: "graphite",
	contrast: "cobalt",
	"dark-contrast": "cobalt",
	cyan: "cyan-lab",
	"violet-lab": "sailor",
	// Pre-mineral-family names, HANDOFF.md 2026-07-02: legacy alias
	// -> graphite, copilot -> cobalt, kode -> amethyst. claude was amber until
	// PHASE-1 added a real claude theme; the alias is gone so a saved "claude"
	// preference now resolves to the actual claude theme. 2026-08: the theme
	// itself was renamed claude -> mint (no rival branding); the old name stays
	// as an alias so saved preferences keep working. The real terminal-native
	// twin lives under the name "terminal" (2026-10-14), so a legacy "codex"
	// preference still maps to aurora, its pre-rename identity.
	codex: "aurora",
	claude: "mint",
	copilot: "cobalt",
	kode: "amethyst",
};

function resolveThemeName(name: string): string {
	return THEME_ALIASES[name] ?? name;
}
export function getTheme(name: string | undefined): Theme {
	const key = resolveThemeName(name ?? "");
	return THEMES[key] ?? THEMES["ledger"]!;
}

// During the Nakata rename ~/.svelka became a compatibility symlink to ~/.nakata.
// Private-state IO intentionally rejects symlinked directory segments, so persist
// new preferences in the canonical real directory while retaining a legacy read
// fallback for installations that have not migrated yet.
const THEME_DIRECTORIES = [".nakata"] as const;
const LEGACY_THEME_DIRECTORIES = [".svelka"] as const;
const THEME_FILE = "theme";

export function loadThemeName(home: string = homedir()): string {
	const canonical = readPrivateUtf8(home, THEME_DIRECTORIES, THEME_FILE);
	const stored = canonical ?? readPrivateUtf8(home, LEGACY_THEME_DIRECTORIES, THEME_FILE);
	if (stored === null) return "ledger";
	const raw = stored.trim();
	const name = resolveThemeName(raw);
	if (!themeNames().includes(name)) return "ledger";
	if (raw !== name) {
		// Alias migration is best-effort and uses the same trusted private-state
		// boundary as the read, so startup can never rewrite through a symlink.
		writePrivateUtf8(home, THEME_DIRECTORIES, THEME_FILE, name);
	}
	return name;
}

export function saveThemeName(name: string, home: string = homedir()): boolean {
	const resolved = resolveThemeName(name);
	if (!themeNames().includes(resolved)) return false;
	return writePrivateUtf8(home, THEME_DIRECTORIES, THEME_FILE, resolved);
}
