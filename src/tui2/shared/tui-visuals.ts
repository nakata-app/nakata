/**
 * Paylasilan TUI gorsel katmani: spinner frame'leri, status kelimeleri, bash
 * fiilleri ve shimmer segment mantigi. SAF (render-bagimsiz) - React (App.tsx)
 * buradan okur, tek kaynak.
 *
 * animationFrame(elapsedMs, frameMs, N) ile suruluur (animation-clock.ts).
 */

import { animationFrame } from "./animation-clock.ts";

// --- Spinner (tool/fleet kartlari + status satiri) ---
export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/**
 * Busy-state braille cadence (ms). The generic busy spinner uses 80ms; the
 * status indicator is 32ms. TUI2 uses this constant; the React TUI advances
 * with its own useAnimationTimer(120) cadence.
 */
export const BRAILLE_SPINNER_TICK_MS = 80;

export const THEME_SPINNER_FRAMES: Record<string, string[]> = {
	cobalt: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
	amber: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
	amethyst: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
	phosphor: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
	synthwave: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
	abyss: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
	ember: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
	sakura: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
	svelka: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
	// Every theme shares the same braille cadence so a running tool reads as
	// visibly animated across the board (matches App.tsx). Single-width only.
	"cyan-lab": ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
	sailor: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
	slate: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
	obsidian: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
	mint: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
	loom: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
	lava: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
	graphite: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
	// Eva: NERV MAGI çemberi — dönen bir halka hissi veren tek genişlikli
	// sekans. Braille yerine dönen kadran işaretleri (◐◓◑◒) + amber pulse.
	eva: ["◐", "◓", "◑", "◒"],
	// Pikachu: yuksek voltaj cakmasi. Simsek + kivircim donusu, sari pulse
	// ile senkron. Tek genislikli glifler, her terminalde guvenli.
	pikachu: ["⚡", "✦", "ϟ", "✧"],
};

export function spinnerFrames(themeName?: string): string[] {
	return themeName
		? (THEME_SPINNER_FRAMES[themeName] ?? SPINNER_FRAMES)
		: SPINNER_FRAMES;
}
// --- Status kelimeleri (busy status satiri, donerek degisir) ---
export const STATUS_WORDS = [
	"Synthesizing",
	"Reasoning",
	"Weaving",
	"Forging",
	"Composing",
	"Pondering",
	"Distilling",
	"Untangling",
	"Crystallizing",
	"Percolating",
	"Charting",
];

// --- Bash fiilleri (bash tool kartlari) ---
export const BASH_VERBS = [
	"Ran",
	"Executed",
	"Fired",
	"Launched",
	"Invoked",
	"Spun",
	"Kicked",
	"Triggered",
];

// --- Zeus bolt: the ⚡ icon on a running worker glows, shifting from gold to white. ---
// animationFrame 4 evreli dongu ile (koyu amber -> gold -> cornsilk -> amber)
// simsek cakmasi hissi verir. Taban koyu amber; her evre truecolor hex.
// Test edilebilir saf fonksiyon: zeusBoltColor(elapsedMs) -> hex renk.
export const ZEUS_BOLT_FRAME_MS = 90;
export const ZEUS_BOLT_COLORS = [
	"#8A5A00", // evre 0: koyu amber (sakin taban)
	"#FFD700", // evre 1: gold (parlama)
	"#FFF8DC", // evre 2: cornsilk (tepe cakma)
	"#FFAA00", // evre 3: amber (sonme)
] as const;

export function zeusBoltColor(elapsedMs: number): string {
	return ZEUS_BOLT_COLORS[
		animationFrame(elapsedMs, ZEUS_BOLT_FRAME_MS, ZEUS_BOLT_COLORS.length)
	]!;
}// --- Tool card action label (React toolActionLine counterpart) ---
// Bash: "Ran ls -la" (a verb stable per id). Others: a meaningful label.
let bashVerbIdx = 0;
const MAX_BASH_VERB_CACHE = 512;
const bashVerbCache = new Map<string, string>();
export function bashVerb(id: string): string {
	let v = bashVerbCache.get(id);
	if (!v) {
		bashVerbIdx = (bashVerbIdx + 1) % BASH_VERBS.length;
		v = BASH_VERBS[bashVerbIdx]!;
		if (bashVerbCache.size >= MAX_BASH_VERB_CACHE) {
			const oldest = bashVerbCache.keys().next().value;
			if (oldest !== undefined) bashVerbCache.delete(oldest);
		}
		bashVerbCache.set(id, v);
	}
	return v;
}

/** Permission modu rengi (React permissionModeColor ile birebir). */
export function permissionModeColor(mode?: string): string | null {
	if (mode === "plan") return "rgb(108,150,224)";
	if (mode === "autoMode") return "rgb(120,225,120)";
	if (mode === "acceptEdits") return "rgb(235,75,75)";
	if (mode === "bypassPermissions" || mode === "dontAsk")
		return "rgb(150,150,150)";
	return null;
}

/** Permission modu rozeti: {sym, color} veya null (normal mod). React paritesi. */
export function permissionModeBadge(
	mode?: string,
): { sym: string; color: string } | null {
	const color = permissionModeColor(mode);
	if (!color) return null;
	const sym =
		mode === "plan"
			? "/plan mode"
			: mode === "autoMode"
				? "⏵⏵ auto mode"
				: mode === "acceptEdits"
					? "⏵⏵ accept edits"
					: "⏵⏵ bypass permissions";
	return { sym, color };
}