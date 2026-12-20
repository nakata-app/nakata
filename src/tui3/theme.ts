import { homedir } from "node:os";
import { readPrivateUtf8, writePrivateUtf8 } from "../tui2/shared/private-state.ts";
import { type Theme as ClassicTheme, themeNames as classicThemeNames, getTheme as getClassicTheme } from "../tui2/shared/theme.ts";
import { mixRgb, parseRgb } from "./ansi-compose.ts";

export interface Tui3SyntaxPalette {
	keyword: string;
	type: string;
	number: string;
	string: string;
	comment: string;
	function: string;
	variable: string;
	operator: string;
	punctuation: string;
}

export interface Tui3Theme {
	name: string;
	label: string;
	mode: "dark" | "light";
	/** Deepest root terminal canvas. */
	canvasBg: string;
	/** Recessed surface for tool cards, diffs, code fences, and HUD strips. */
	panelBg: string;
	/** Elevated surface for user turn bands, composer dock, and inline code pills. */
	elevatedBg: string;
	/** Interactive pointer-hover surface. */
	hoverBg: string;
	/** Subtle horizontal hairlines and vertical split dividers. */
	hairline: string;
	/** Focused/active border tone. */
	borderActive: string;
	/** Crisp readable primary prose (never harsh pure white on dark mode). */
	textPrimary: string;
	/** Secondary body / tool verb text. */
	textSecondary: string;
	/** Muted metadata, timestamps, secondary hints. */
	textMuted: string;
	/** Very quiet structural glyphs, line numbers, dimmed fillers. */
	textDim: string;
	/** Nakata flagship warm accent (gold/amber in Nocturne). */
	accentPrimary: string;
	/** Path / target / link / secondary accent. */
	accentSecondary: string;
	/** Thinking / reasoning stream & thought scanner base accent. */
	accentThinking: string;
	/** Success / added / healthy state accent. */
	accentSuccess: string;
	/** Attention / permission / stall warning accent. */
	accentWarning: string;
	/** Error / deleted accent. */
	accentError: string;
	/** Diff additions & deletions: calm line tint + vivid token-pill highlight + gutter tint. */
	diffAddLineBg: string;
	diffAddWordBg: string;
	diffAddGutterBg: string;
	diffAddSign: string;
	diffDelLineBg: string;
	diffDelWordBg: string;
	diffDelGutterBg: string;
	diffDelSign: string;
	diffContextBg: string;
	diffHunkHeader: string;
	diffLineNumber: string;
	/** Inline code pill foreground and background. */
	inlineCodeFg: string;
	inlineCodeBg: string;
	/** Fenced code card background and header badge tone. */
	codeBg: string;
	codeLangFg: string;
	/** Full syntax scope palette used inside code fences, diffs, and shell previews. */
	syntax: Tui3SyntaxPalette;
	/** Classic Theme shape bridged for shared overlay panels (Swarm, Wire, Pickers). */
	legacyTheme: ClassicTheme;
}

function buildLegacyBridge(t: Omit<Tui3Theme, "legacyTheme">): ClassicTheme {
	return {
		name: t.name,
		presentation: "ledger",
		header: t.accentPrimary,
		user: t.textPrimary,
		userBg: t.elevatedBg,
		assistantBg: t.canvasBg,
		diffBg: t.panelBg,
		diffAddBg: t.diffAddLineBg,
		diffRemoveBg: t.diffDelLineBg,
		diffAddFg: t.diffAddSign,
		assistant: t.textPrimary,
		thinking: t.textMuted,
		toolRunning: t.accentSecondary,
		toolOk: t.accentSuccess,
		toolError: t.accentError,
		toolName: t.accentPrimary,
		toolTitle: t.textSecondary,
		toolTarget: t.accentSecondary,
		toolMeta: t.textMuted,
		toolRange: t.accentWarning,
		toolDiffContext: t.textMuted,
		toolDiffAdded: t.diffAddSign,
		toolDiffRemoved: t.diffDelSign,
		syntaxKeyword: t.syntax.keyword,
		syntaxType: t.syntax.type,
		syntaxNumber: t.syntax.number,
		syntaxString: t.syntax.string,
		syntaxComment: t.syntax.comment,
		syntaxFunction: t.syntax.function,
		syntaxVariable: t.syntax.variable,
		syntaxOperator: t.syntax.operator,
		syntaxPunctuation: t.syntax.punctuation,
		toolPendingBg: t.panelBg,
		toolSuccessBg: t.diffAddGutterBg,
		toolErrorBg: t.diffDelGutterBg,
		system: t.textMuted,
		permission: t.accentWarning,
		question: t.accentSecondary,
		activityNarration: t.textSecondary,
		prompt: t.textPrimary,
		goal: t.accentPrimary,
		screenBg: t.canvasBg,
		headerBg: t.panelBg,
		footerBg: t.panelBg,
		surfaceBg: t.elevatedBg,
		recessedBg: t.panelBg,
		hairline: t.hairline,
		userRail: t.accentPrimary,
		pillBg: t.elevatedBg,
		composerHint: t.textMuted,
		markdown: {
			heading: t.accentPrimary,
			inlineCode: t.inlineCodeFg,
			code: t.textSecondary,
			codeBg: t.codeBg,
			quote: t.textMuted,
			listMarker: t.accentPrimary,
			link: t.accentSecondary,
			border: t.hairline,
		},
	};
}

function defineTui3Theme(raw: Omit<Tui3Theme, "legacyTheme">): Tui3Theme {
	return {
		...raw,
		legacyTheme: buildLegacyBridge(raw),
	};
}

const NOCTURNE = defineTui3Theme({
	name: "nocturne",
	label: "Nocturne (deep obsidian · warm amber & sky)",
	mode: "dark",
	canvasBg: "#06070a",
	panelBg: "#0d1017",
	elevatedBg: "#141923",
	hoverBg: "#1b2230",
	hairline: "#262e3f",
	borderActive: "#4a5878",
	textPrimary: "#eeeeee",
	textSecondary: "#c2c2c2",
	textMuted: "#808080",
	textDim: "#565656",
	accentPrimary: "#fab283",
	accentSecondary: "#5c9cf5",
	accentThinking: "#9d7cd8",
	accentSuccess: "#7fd88f",
	accentWarning: "#f5a742",
	accentError: "#e06c75",
	diffAddLineBg: "#0f2422",
	diffAddWordBg: "#194741",
	diffAddGutterBg: "#0b1c1a",
	diffAddSign: "#4fd6be",
	diffDelLineBg: "#26131c",
	diffDelWordBg: "#522033",
	diffDelGutterBg: "#1d0e15",
	diffDelSign: "#e26a75",
	diffContextBg: "#0d1017",
	diffHunkHeader: "#828bb8",
	diffLineNumber: "#808080",
	inlineCodeFg: "#7fd88f",
	inlineCodeBg: "#181e2b",
	codeBg: "#0d1017",
	codeLangFg: "#808080",
	syntax: {
		keyword: "#9d7cd8",
		type: "#e5c07b",
		number: "#f5a742",
		string: "#7fd88f",
		comment: "#808080",
		function: "#fab283",
		variable: "#e06c75",
		operator: "#56b6c2",
		punctuation: "#eeeeee",
	},
});

const NOCTURNE_COBALT = defineTui3Theme({
	name: "nocturne-cobalt",
	label: "Nocturne Cobalt (midnight blue · electric sky)",
	mode: "dark",
	canvasBg: "#080c16",
	panelBg: "#0f1524",
	elevatedBg: "#161f33",
	hoverBg: "#1e2942",
	hairline: "#23304c",
	borderActive: "#3d5380",
	textPrimary: "#e6edf9",
	textSecondary: "#adc0e0",
	textMuted: "#6c7fa3",
	textDim: "#475573",
	accentPrimary: "#60a5fa",
	accentSecondary: "#5eead4",
	accentThinking: "#818cf8",
	accentSuccess: "#34d399",
	accentWarning: "#fbbf24",
	accentError: "#fb7185",
	diffAddLineBg: "#102826",
	diffAddWordBg: "#1a4d46",
	diffAddGutterBg: "#0c201e",
	diffAddSign: "#34d399",
	diffDelLineBg: "#2c1724",
	diffDelWordBg: "#59233d",
	diffDelGutterBg: "#22121c",
	diffDelSign: "#fb7185",
	diffContextBg: "#0f1524",
	diffHunkHeader: "#7dd3fc",
	diffLineNumber: "#5a6d91",
	inlineCodeFg: "#93c5fd",
	inlineCodeBg: "#19243b",
	codeBg: "#0b101d",
	codeLangFg: "#788cb3",
	syntax: {
		keyword: "#93c5fd",
		type: "#5eead4",
		number: "#fbbf24",
		string: "#6ee7b7",
		comment: "#647699",
		function: "#60a5fa",
		variable: "#e2e8f0",
		operator: "#7dd3fc",
		punctuation: "#94a3b8",
	},
});

const NOCTURNE_EMBER = defineTui3Theme({
	name: "nocturne-ember",
	label: "Nocturne Ember (volcanic carbon · warm copper)",
	mode: "dark",
	canvasBg: "#0e0b0a",
	panelBg: "#161210",
	elevatedBg: "#1f1916",
	hoverBg: "#29211d",
	hairline: "#332924",
	borderActive: "#59453c",
	textPrimary: "#f2ebe6",
	textSecondary: "#c4b6ad",
	textMuted: "#877870",
	textDim: "#594e48",
	accentPrimary: "#fb923c",
	accentSecondary: "#38bdf8",
	accentThinking: "#f472b6",
	accentSuccess: "#4ade80",
	accentWarning: "#facc15",
	accentError: "#f87171",
	diffAddLineBg: "#15261c",
	diffAddWordBg: "#224a31",
	diffAddGutterBg: "#101e16",
	diffAddSign: "#4ade80",
	diffDelLineBg: "#2d181a",
	diffDelWordBg: "#5e272c",
	diffDelGutterBg: "#231214",
	diffDelSign: "#f87171",
	diffContextBg: "#161210",
	diffHunkHeader: "#fdba74",
	diffLineNumber: "#73655e",
	inlineCodeFg: "#fdba74",
	inlineCodeBg: "#261e1a",
	codeBg: "#120e0d",
	codeLangFg: "#94847b",
	syntax: {
		keyword: "#fb923c",
		type: "#38bdf8",
		number: "#facc15",
		string: "#86efac",
		comment: "#7d6f67",
		function: "#fdba74",
		variable: "#f2ebe6",
		operator: "#fca5a5",
		punctuation: "#a89990",
	},
});

const DAYLIGHT = defineTui3Theme({
	name: "daylight",
	label: "Daylight (warm ivory paper · crisp ink)",
	mode: "light",
	canvasBg: "#f7f6f2",
	panelBg: "#efede6",
	elevatedBg: "#e6e3da",
	hoverBg: "#dedad0",
	hairline: "#d4cfc4",
	borderActive: "#9e988b",
	textPrimary: "#1b1e26",
	textSecondary: "#404654",
	textMuted: "#6f7687",
	textDim: "#9ca2b0",
	accentPrimary: "#b45309",
	accentSecondary: "#0284c7",
	accentThinking: "#7c3aed",
	accentSuccess: "#0f766e",
	accentWarning: "#b45309",
	accentError: "#be123c",
	diffAddLineBg: "#dcf2ea",
	diffAddWordBg: "#b0e4d1",
	diffAddGutterBg: "#cde9df",
	diffAddSign: "#0f766e",
	diffDelLineBg: "#fae0e5",
	diffDelWordBg: "#f2b8c3",
	diffDelGutterBg: "#f4ced6",
	diffDelSign: "#be123c",
	diffContextBg: "#efede6",
	diffHunkHeader: "#0369a1",
	diffLineNumber: "#7e8494",
	inlineCodeFg: "#6d28d9",
	inlineCodeBg: "#e3e0ec",
	codeBg: "#ebe8e0",
	codeLangFg: "#646b7d",
	syntax: {
		keyword: "#6d28d9",
		type: "#0369a1",
		number: "#b45309",
		string: "#0f766e",
		comment: "#737a8c",
		function: "#92400e",
		variable: "#1b1e26",
		operator: "#0284c7",
		punctuation: "#525866",
	},
});

const NOCTURNE_JADE = defineTui3Theme({
	name: "nocturne-jade",
	label: "Nocturne Jade (deep pine obsidian · emerald & sea-glass)",
	mode: "dark",
	canvasBg: "#050807",
	panelBg: "#0b120f",
	elevatedBg: "#111c17",
	hoverBg: "#182720",
	hairline: "#21352c",
	borderActive: "#3d6653",
	textPrimary: "#ebf4ef",
	textSecondary: "#b3cabd",
	textMuted: "#6e877a",
	textDim: "#46594f",
	accentPrimary: "#34d399",
	accentSecondary: "#67e8f9",
	accentThinking: "#818cf8",
	accentSuccess: "#4ade80",
	accentWarning: "#f59e0b",
	accentError: "#fb7185",
	diffAddLineBg: "#0d261c",
	diffAddWordBg: "#174d38",
	diffAddGutterBg: "#091d15",
	diffAddSign: "#34d399",
	diffDelLineBg: "#29131c",
	diffDelWordBg: "#592136",
	diffDelGutterBg: "#1f0e15",
	diffDelSign: "#fb7185",
	diffContextBg: "#0b120f",
	diffHunkHeader: "#67e8f9",
	diffLineNumber: "#5c7568",
	inlineCodeFg: "#6ee7b7",
	inlineCodeBg: "#15241e",
	codeBg: "#0a100e",
	codeLangFg: "#6e877a",
	syntax: {
		keyword: "#818cf8",
		type: "#67e8f9",
		number: "#f59e0b",
		string: "#6ee7b7",
		comment: "#5e7569",
		function: "#34d399",
		variable: "#ebf4ef",
		operator: "#99f6e4",
		punctuation: "#8fa89b",
	},
});

const NOCTURNE_PLUM = defineTui3Theme({
	name: "nocturne-plum",
	label: "Nocturne Plum (velvet midnight · violet & ice cyan)",
	mode: "dark",
	canvasBg: "#07060b",
	panelBg: "#100e18",
	elevatedBg: "#171423",
	hoverBg: "#201c31",
	hairline: "#2c2642",
	borderActive: "#564980",
	textPrimary: "#efeaf7",
	textSecondary: "#beb4d4",
	textMuted: "#7c7296",
	textDim: "#504866",
	accentPrimary: "#c084fc",
	accentSecondary: "#7dd3fc",
	accentThinking: "#e879f9",
	accentSuccess: "#34d399",
	accentWarning: "#fbbf24",
	accentError: "#fb7185",
	diffAddLineBg: "#0f2422",
	diffAddWordBg: "#194842",
	diffAddGutterBg: "#0b1c1a",
	diffAddSign: "#34d399",
	diffDelLineBg: "#2c1421",
	diffDelWordBg: "#5c213d",
	diffDelGutterBg: "#220f1a",
	diffDelSign: "#fb7185",
	diffContextBg: "#100e18",
	diffHunkHeader: "#a5b4fc",
	diffLineNumber: "#685e82",
	inlineCodeFg: "#d8b4fe",
	inlineCodeBg: "#1d182b",
	codeBg: "#0e0c15",
	codeLangFg: "#7c7296",
	syntax: {
		keyword: "#e879f9",
		type: "#7dd3fc",
		number: "#fbbf24",
		string: "#5eead4",
		comment: "#6a6085",
		function: "#c084fc",
		variable: "#efeaf7",
		operator: "#a5b4fc",
		punctuation: "#9e94b8",
	},
});

const NOCTURNE_CRIMSON = defineTui3Theme({
	name: "nocturne-crimson",
	label: "Nocturne Crimson (black onyx · ruby & champagne)",
	mode: "dark",
	canvasBg: "#090608",
	panelBg: "#120c10",
	elevatedBg: "#1c1218",
	hoverBg: "#261821",
	hairline: "#36222e",
	borderActive: "#693d56",
	textPrimary: "#f5ecf0",
	textSecondary: "#cbb7c0",
	textMuted: "#8a737e",
	textDim: "#594750",
	accentPrimary: "#f43f5e",
	accentSecondary: "#38bdf8",
	accentThinking: "#f59e0b",
	accentSuccess: "#34d399",
	accentWarning: "#fbbf24",
	accentError: "#fb7185",
	diffAddLineBg: "#0f241f",
	diffAddWordBg: "#19473c",
	diffAddGutterBg: "#0b1c18",
	diffAddSign: "#34d399",
	diffDelLineBg: "#2e131b",
	diffDelWordBg: "#612034",
	diffDelGutterBg: "#240e15",
	diffDelSign: "#f43f5e",
	diffContextBg: "#120c10",
	diffHunkHeader: "#fda4af",
	diffLineNumber: "#755e6a",
	inlineCodeFg: "#fda4af",
	inlineCodeBg: "#24171f",
	codeBg: "#100a0e",
	codeLangFg: "#8a737e",
	syntax: {
		keyword: "#f43f5e",
		type: "#38bdf8",
		number: "#fbbf24",
		string: "#6ee7b7",
		comment: "#735d68",
		function: "#fda4af",
		variable: "#f5ecf0",
		operator: "#7dd3fc",
		punctuation: "#a8919c",
	},
});

const ZEN = defineTui3Theme({
	name: "zen",
	label: "Zen (calm charcoal · warm sand & crisp sky)",
	mode: "dark",
	canvasBg: "#101114",
	panelBg: "#16181d",
	elevatedBg: "#1e2128",
	hoverBg: "#282c36",
	hairline: "#2b2f3a",
	borderActive: "#4e5566",
	textPrimary: "#e8e8ec",
	textSecondary: "#c4c6cf",
	textMuted: "#8b8f9c",
	textDim: "#5d616e",
	accentPrimary: "#e2be68",
	accentSecondary: "#56b6e6",
	accentThinking: "#b497f0",
	accentSuccess: "#5ad48f",
	accentWarning: "#eab308",
	accentError: "#f27474",
	diffAddLineBg: "#10241b",
	diffAddWordBg: "#1a4733",
	diffAddGutterBg: "#0d1d16",
	diffAddSign: "#5ad48f",
	diffDelLineBg: "#2a1417",
	diffDelWordBg: "#572229",
	diffDelGutterBg: "#211012",
	diffDelSign: "#f27474",
	diffContextBg: "#16181d",
	diffHunkHeader: "#7dd3fc",
	diffLineNumber: "#717684",
	inlineCodeFg: "#7dd3fc",
	inlineCodeBg: "#222630",
	codeBg: "#131519",
	codeLangFg: "#8b8f9c",
	syntax: {
		keyword: "#c084fc",
		type: "#56b6e6",
		number: "#eab308",
		string: "#6ee7b7",
		comment: "#7a7e8c",
		function: "#f2cc5a",
		variable: "#e4e4e7",
		operator: "#a1a1aa",
		punctuation: "#a1a1aa",
	},
});

const TUI3_THEMES: Record<string, Tui3Theme> = {
	nocturne: NOCTURNE,
	"nocturne-jade": NOCTURNE_JADE,
	"nocturne-plum": NOCTURNE_PLUM,
	"nocturne-crimson": NOCTURNE_CRIMSON,
	"nocturne-cobalt": NOCTURNE_COBALT,
	"nocturne-ember": NOCTURNE_EMBER,
	daylight: DAYLIGHT,
	zen: ZEN,
};

// Nakata's own signature look is the classic "svelka" lime-on-black theme:
// startup must land there unless the operator saved an explicit choice.
export const TUI3_DEFAULT_THEME = "svelka";

export function tui3ThemeNames(): string[] {
	const core = [
		"nocturne",
		"nocturne-jade",
		"nocturne-plum",
		"nocturne-crimson",
		"nocturne-cobalt",
		"nocturne-ember",
		"daylight",
		"zen",
	];
	const extra = classicThemeNames().filter((n) => !core.includes(n));
	return [...core, ...extra];
}

const ANSI_DARK_MAP: Record<string, string> = {
	"ansi:black": "#181a20",
	"ansi:red": "#e06c75",
	"ansi:green": "#7fd88f",
	"ansi:yellow": "#e5c07b",
	"ansi:blue": "#61afef",
	"ansi:magenta": "#c678dd",
	"ansi:cyan": "#56b6c2",
	"ansi:white": "#e6e8ee",
	"ansi:blackBright": "#7a8090",
	"ansi:redBright": "#f47067",
	"ansi:greenBright": "#6ee7b7",
	"ansi:yellowBright": "#facc15",
	"ansi:blueBright": "#79c0ff",
	"ansi:magentaBright": "#d2a8ff",
	"ansi:cyanBright": "#76e4f7",
	"ansi:whiteBright": "#f5f7fa",
};

const ANSI_LIGHT_MAP: Record<string, string> = {
	"ansi:black": "#1b1e26",
	"ansi:red": "#be123c",
	"ansi:green": "#0f766e",
	"ansi:yellow": "#a16207",
	"ansi:blue": "#1d4ed8",
	"ansi:magenta": "#7e22ce",
	"ansi:cyan": "#0369a1",
	"ansi:white": "#404654",
	"ansi:blackBright": "#646b7d",
	"ansi:redBright": "#e11d48",
	"ansi:greenBright": "#059669",
	"ansi:yellowBright": "#b45309",
	"ansi:blueBright": "#2563eb",
	"ansi:magentaBright": "#9333ea",
	"ansi:cyanBright": "#0284c7",
	"ansi:whiteBright": "#1b1e26",
};

function rgbToStr(rgb: [number, number, number]): string {
	return `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
}

function resolveColorToken(raw: string | undefined, fallback: string, mode: "dark" | "light"): string {
	if (!raw) return fallback;
	if (parseRgb(raw)) return raw;
	const table = mode === "light" ? ANSI_LIGHT_MAP : ANSI_DARK_MAP;
	return table[raw] ?? fallback;
}

function relativeLuminance(color: string): number {
	const rgb = parseRgb(color);
	if (!rgb) return 0;
	const chan = (v: number): number => {
		const s = v / 255;
		return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
	};
	return 0.2126 * chan(rgb[0]) + 0.7152 * chan(rgb[1]) + 0.0722 * chan(rgb[2]);
}

function contrastRatio(a: string, b: string): number {
	const l1 = relativeLuminance(a);
	const l2 = relativeLuminance(b);
	return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function rgbDistance(a: string, b: string): number {
	const ra = parseRgb(a);
	const rb = parseRgb(b);
	if (!ra || !rb) return 999;
	return Math.abs(ra[0] - rb[0]) + Math.abs(ra[1] - rb[1]) + Math.abs(ra[2] - rb[2]);
}

function shiftSurface(color: string, delta: number): string {
	const rgb = parseRgb(color);
	if (!rgb) return color;
	const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
	return rgbToStr([clamp(rgb[0] + delta), clamp(rgb[1] + delta), clamp(rgb[2] + delta)]);
}

function ensureContrast(
	fg: string,
	bgList: readonly string[],
	minRatio: number,
	mode: "dark" | "light",
): string {
	const passes = (candidate: string) =>
		bgList.every((bg) => contrastRatio(candidate, bg) >= minRatio);
	if (passes(fg)) return fg;
	const target: [number, number, number] = mode === "light" ? [20, 23, 30] : [242, 245, 250];
	const fgRgb = parseRgb(fg);
	if (!fgRgb) return rgbToStr(target);
	for (let step = 1; step <= 10; step++) {
		const mixed = mixRgb(fgRgb, target, step / 10);
		if (passes(mixed)) return mixed;
	}
	return rgbToStr(target);
}

/** Upgrade a classic TUI2 theme into TUI3 surface hierarchy cleanly with automatic contrast and collision guards. */
function elevateClassicTheme(classic: ClassicTheme): Tui3Theme {
	const rawCanvas = classic.screenBg && parseRgb(classic.screenBg) ? classic.screenBg : undefined;
	const isLight =
		classic.name === "light" || (rawCanvas !== undefined && relativeLuminance(rawCanvas) > 0.42);
	const mode: "dark" | "light" = isLight ? "light" : "dark";
	const base = isLight ? DAYLIGHT : NOCTURNE;

	const canvasBg = resolveColorToken(classic.screenBg, base.canvasBg, mode);
	const rawPanel = resolveColorToken(classic.recessedBg ?? classic.assistantBg, base.panelBg, mode);
	const panelBg =
		rgbDistance(rawPanel, canvasBg) < 12
			? shiftSurface(canvasBg, isLight ? -10 : 8)
			: rawPanel;
	const rawElevated = resolveColorToken(classic.surfaceBg ?? classic.userBg, base.elevatedBg, mode);
	const elevatedBg =
		rgbDistance(rawElevated, canvasBg) < 18
			? shiftSurface(panelBg, isLight ? -10 : 9)
			: rawElevated;
	const hoverBg = shiftSurface(elevatedBg, isLight ? -11 : 12);
	const inlineCodeBg = shiftSurface(panelBg, isLight ? -10 : 10);
	const codeBg = resolveColorToken(classic.markdown.codeBg, panelBg, mode);
	const hairline = resolveColorToken(classic.hairline ?? classic.markdown.border, base.hairline, mode);
	const borderActive = shiftSurface(hairline, isLight ? -24 : 28);

	const surfaces = [canvasBg, panelBg, elevatedBg, hoverBg];
	const rawPrimary =
		classic.assistant && classic.assistant !== "rgb(255,255,255)"
			? resolveColorToken(classic.assistant, base.textPrimary, mode)
			: base.textPrimary;
	const textPrimary = ensureContrast(rawPrimary, surfaces, 6.0, mode);
	const textSecondary = ensureContrast(
		resolveColorToken(classic.toolTitle, base.textSecondary, mode),
		[canvasBg, panelBg, elevatedBg],
		4.0,
		mode,
	);
	const textMuted = ensureContrast(
		resolveColorToken(classic.system, base.textMuted, mode),
		[canvasBg, panelBg, elevatedBg],
		2.6,
		mode,
	);
	const textDim = ensureContrast(base.textDim, [canvasBg, panelBg], 1.8, mode);

	const accentPrimary = ensureContrast(
		resolveColorToken(classic.header, base.accentPrimary, mode),
		[canvasBg, panelBg, elevatedBg],
		3.8,
		mode,
	);
	const accentSecondary = ensureContrast(
		resolveColorToken(classic.toolTarget ?? classic.question, base.accentSecondary, mode),
		[canvasBg, panelBg, elevatedBg],
		3.5,
		mode,
	);
	const accentThinking = ensureContrast(
		classic.name === "ozgun" || classic.name === "eva"
			? "#e5c07b"
			: resolveColorToken(classic.markdown.inlineCode, base.accentThinking, mode),
		[canvasBg, panelBg],
		3.5,
		mode,
	);
	const accentSuccess = ensureContrast(
		resolveColorToken(classic.toolOk, base.accentSuccess, mode),
		[canvasBg, panelBg, elevatedBg],
		3.5,
		mode,
	);
	const accentWarning = ensureContrast(
		resolveColorToken(classic.permission, base.accentWarning, mode),
		[canvasBg, panelBg, elevatedBg],
		3.5,
		mode,
	);
	const accentError = ensureContrast(
		resolveColorToken(classic.toolError, base.accentError, mode),
		[canvasBg, panelBg, elevatedBg],
		3.5,
		mode,
	);
	const inlineCodeFg = ensureContrast(
		resolveColorToken(classic.markdown.inlineCode, base.inlineCodeFg, mode),
		[inlineCodeBg, panelBg, canvasBg],
		4.0,
		mode,
	);

	return defineTui3Theme({
		name: classic.name,
		label: `${classic.name} (elevated)`,
		mode,
		canvasBg,
		panelBg,
		elevatedBg,
		hoverBg,
		hairline,
		borderActive,
		textPrimary,
		textSecondary,
		textMuted,
		textDim,
		accentPrimary,
		accentSecondary,
		accentThinking,
		accentSuccess,
		accentWarning,
		accentError,
		diffAddLineBg: resolveColorToken(classic.diffAddBg, base.diffAddLineBg, mode),
		diffAddWordBg: base.diffAddWordBg,
		diffAddGutterBg: base.diffAddGutterBg,
		diffAddSign: resolveColorToken(classic.toolDiffAdded ?? classic.diffAddFg, base.diffAddSign, mode),
		diffDelLineBg: resolveColorToken(classic.diffRemoveBg, base.diffDelLineBg, mode),
		diffDelWordBg: base.diffDelWordBg,
		diffDelGutterBg: base.diffDelGutterBg,
		diffDelSign:
			classic.toolDiffRemoved && classic.toolDiffRemoved !== "rgb(255,255,255)"
				? resolveColorToken(classic.toolDiffRemoved, base.diffDelSign, mode)
				: base.diffDelSign,
		diffContextBg: panelBg,
		diffHunkHeader: base.diffHunkHeader,
		diffLineNumber: textMuted,
		inlineCodeFg,
		inlineCodeBg,
		codeBg,
		codeLangFg: textMuted,
		syntax: {
			keyword: resolveColorToken(classic.syntaxKeyword, base.syntax.keyword, mode),
			type: resolveColorToken(classic.syntaxType, base.syntax.type, mode),
			number: resolveColorToken(classic.syntaxNumber, base.syntax.number, mode),
			string: resolveColorToken(classic.syntaxString, base.syntax.string, mode),
			comment: resolveColorToken(classic.syntaxComment, base.syntax.comment, mode),
			function: resolveColorToken(classic.syntaxFunction, base.syntax.function, mode),
			variable: resolveColorToken(classic.syntaxVariable, base.syntax.variable, mode),
			operator: resolveColorToken(classic.syntaxOperator, base.syntax.operator, mode),
			punctuation: resolveColorToken(classic.syntaxPunctuation, base.syntax.punctuation, mode),
		},
	});
}

export function getTui3Theme(name: string | undefined): Tui3Theme {
	if (!name) return NOCTURNE;
	const direct = TUI3_THEMES[name];
	if (direct) return direct;
	const classic = getClassicTheme(name);
	if (classic.name === name) return elevateClassicTheme(classic);
	return NOCTURNE;
}

const TUI3_THEME_DIRS = [".nakata"] as const;
const TUI3_THEME_FILE = "tui3-theme";

export function loadTui3ThemeName(home: string = homedir()): string {
	const stored = readPrivateUtf8(home, TUI3_THEME_DIRS, TUI3_THEME_FILE);
	if (!stored) return TUI3_DEFAULT_THEME;
	const trimmed = stored.trim();
	if (!trimmed) return TUI3_DEFAULT_THEME;
	return tui3ThemeNames().includes(trimmed) || getClassicTheme(trimmed).name === trimmed
		? trimmed
		: TUI3_DEFAULT_THEME;
}

export function saveTui3ThemeName(name: string, home: string = homedir()): boolean {
	if (!tui3ThemeNames().includes(name) && getClassicTheme(name).name !== name) return false;
	return writePrivateUtf8(home, TUI3_THEME_DIRS, TUI3_THEME_FILE, name);
}
