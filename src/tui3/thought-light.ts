import type { TranscriptRow } from "../interactive-core/turn-state.ts";
import { BRAILLE_SPINNER_TICK_MS, spinnerFrames } from "../tui2/shared/tui-visuals.ts";
import { wrapLine } from "../tui2/shared/wrap-line.ts";
import {
	clipAnsi,
	mixRgb,
	paintCardRow,
	paintFg,
	paintFgBold,
	paintFgItalic,
	paintSurfaceBand,
	parseRgb,
	type RgbTuple,
	visibleWidth,
} from "./ansi-compose.ts";
import type { Tui3Theme } from "./theme.ts";

export type ThoughtMode = "thinking" | "tool" | "edit" | "recovering" | "swarm";

interface ScannerPalette {
	idle: RgbTuple;
	mid: RgbTuple;
	peak: RgbTuple;
	textBase: RgbTuple;
	textGlow: RgbTuple;
}

const DEFAULT_IDLE: RgbTuple = [75, 75, 85];

function mixTuple(from: RgbTuple, to: RgbTuple, t: number): RgbTuple {
	const k = Math.max(0, Math.min(1, t));
	return [
		Math.round(from[0] + (to[0] - from[0]) * k),
		Math.round(from[1] + (to[1] - from[1]) * k),
		Math.round(from[2] + (to[2] - from[2]) * k),
	];
}

function paletteForMode(mode: ThoughtMode, theme: Tui3Theme): ScannerPalette {
	const idle = parseRgb(theme.textDim) ?? DEFAULT_IDLE;
	const textBase = parseRgb(theme.textSecondary) ?? [194, 194, 194];
	switch (mode) {
		case "thinking": {
			const mid = parseRgb(theme.accentThinking) ?? parseRgb(theme.accentPrimary) ?? [229, 192, 123];
			return {
				idle,
				mid,
				peak: mixTuple(mid, [255, 255, 255], 0.3),
				textBase: mixTuple(idle, mid, 0.72),
				textGlow: mixTuple(mid, [255, 255, 255], 0.22),
			};
		}
		case "edit": {
			const mid = parseRgb(theme.accentSuccess) ?? [127, 216, 143];
			return { idle, mid, peak: [224, 255, 232], textBase, textGlow: [236, 255, 240] };
		}
		case "recovering": {
			const mid = parseRgb(theme.accentWarning) ?? [245, 167, 66];
			return { idle, mid, peak: [255, 240, 200], textBase, textGlow: [255, 246, 224] };
		}
		case "swarm": {
			return {
				idle: [110, 84, 24],
				mid: [250, 204, 21],
				peak: [255, 251, 214],
				textBase,
				textGlow: [255, 250, 224],
			};
		}
		case "tool":
		default: {
			const mid = parseRgb(theme.accentSecondary) ?? [92, 156, 245];
			return { idle, mid, peak: [214, 236, 255], textBase, textGlow: [232, 244, 255] };
		}
	}
}

/**
 * Bidirectional cosine-eased Knight-Rider light beam (`■▪⬝`).
 * Runs smoothly on 32ms ticks without invalidating memoized transcript history.
 */
export function renderThoughtScannerBar(
	timeMs: number,
	mode: ThoughtMode,
	theme: Tui3Theme,
	barWidth = 8,
): string {
	const pal = paletteForMode(mode, theme);
	const cycleMs = 1400;
	const rawPhase = ((Math.max(0, timeMs) % cycleMs) / cycleMs) * 2;
	const tri = rawPhase <= 1 ? rawPhase : 2 - rawPhase;
	const eased = 0.5 * (1 - Math.cos(tri * Math.PI));
	const center = eased * (barWidth - 1);
	const trailRadius = 2.8;

	let out = "";
	for (let i = 0; i < barWidth; i++) {
		const dist = Math.abs(i - center);
		const norm = dist <= trailRadius ? Math.cos((dist / trailRadius) * (Math.PI / 2)) : 0;
		const energy = norm * norm;
		const color =
			energy > 0.65
				? mixRgb(pal.mid, pal.peak, (energy - 0.65) / 0.35)
				: mixRgb(pal.idle, pal.mid, energy / 0.65);
		const glyph = energy > 0.78 ? "✦" : energy > 0.42 ? "+" : energy > 0.18 ? "─" : "·";
		out += energy > 0.42 ? paintFgBold(glyph, color) : paintFg(glyph, color);
	}
	return out;
}

/** Travelling specular light sweep across a live status label. */
export function renderShimmerLabel(
	label: string,
	timeMs: number,
	mode: ThoughtMode,
	theme: Tui3Theme,
): string {
	const chars = [...label];
	if (chars.length === 0) return "";
	const pal = paletteForMode(mode, theme);
	const periodMs = 2000;
	const pad = 7;
	const span = chars.length + pad * 2;
	const center = ((Math.max(0, timeMs) % periodMs) / periodMs) * span - pad;
	const bandHalf = 5;

	return chars
		.map((ch, idx) => {
			const d = Math.abs(idx - center);
			const t = d <= bandHalf ? 0.5 * (1 + Math.cos((d / bandHalf) * Math.PI)) : 0;
			const color = mixRgb(pal.textBase, pal.textGlow, t * 0.9);
			return paintFgBold(ch, color);
		})
		.join("");
}

function styleReasoningLine(line: string, theme: Tui3Theme): string {
	const parts = line.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
	return parts
		.map((part) => {
			if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
				return paintFg(part.slice(1, -1), theme.accentThinking);
			}
			if (part.startsWith("**") && part.endsWith("**") && part.length >= 4) {
				return paintFgBold(part.slice(2, -2), theme.accentThinking);
			}
			return paintFgItalic(part, theme.textMuted);
		})
		.join("");
}

/**
 * Choose the settled reasoning header label deterministically per row so it
 * stays mostly "Thought" while occasionally surfacing "Inner Voice" without
 * flickering across redraw frames.
 */
export function settledThoughtLabel(rowId?: string): "Thought" | "Inner Voice" {
	if (!rowId) return "Thought";
	let hash = 2166136261;
	for (let i = 0; i < rowId.length; i++) {
		hash ^= rowId.charCodeAt(i);
		hash = Math.imul(hash, 16777619);
	}
	return (hash >>> 0) % 3 === 1 ? "Inner Voice" : "Thought";
}

/**
 * Render a `thinking` block with subtle `┃` border on `canvasBg` (`paddingLeft=2`),
 * italic `_Thinking:_` stream while live or expanded, and compact fold when settled.
 */
export function renderTui3Thinking(
	row: TranscriptRow,
	width: number,
	theme: Tui3Theme,
	animationTimeMs: number,
): string[] {
	const live = row.status === "live";
	const expanded = row.collapsed === false;
	const rawText = row.content.replace(/\[REDACTED\]/g, "").trim();
	const hasBody = rawText.length > 0;
	const settledLabel = settledThoughtLabel(row.id);

	const elapsedMs = live
		? Math.max(0, animationTimeMs - (row.createdAt ?? animationTimeMs))
		: (row.durationMs ?? 0);
	const duration =
		elapsedMs >= 1000
			? `${(elapsedMs / 1000).toFixed(1)}s`
			: elapsedMs > 0
				? `${elapsedMs}ms`
				: "";

	const rail = { char: "▎", fg: live || expanded ? theme.accentThinking : theme.hairline, padLeft: 2 };
	const contentW = Math.max(1, width - 8);
	const out: string[] = [];

	// Live thinking shares the Braille cadence with the composer/footer spinner so
	// a provider-side reasoning wait reads as motion, not as a blinking glyph.
	const liveBeacon = paintFgBold(brailleSpinnerGlyph(theme.name, animationTimeMs), theme.accentThinking);

	// Thinking stays collapsed by default (both live and settled) until the user
	// explicitly expands it via click or Ctrl+P (`collapsed === false`).
	if (!expanded) {
		if (!live && !hasBody) return out;
		const summary = live
			? `${liveBeacon} ${renderShimmerLabel("Thinking…", animationTimeMs, "thinking", theme)}${duration ? paintFg(` · ${duration}`, theme.textDim) : ""}${paintFg(" ▸", theme.textDim)}`
			: `${paintFg("+", theme.accentThinking)} ${paintFgBold(settledLabel, theme.accentThinking)}${duration ? paintFg(` · ${duration}`, theme.textDim) : ""}${hasBody ? paintFg(" ▸", theme.textDim) : ""}`;
		out.push(paintCardRow(summary, width, theme.canvasBg, theme.canvasBg, 2, rail));
		return out;
	}

	const rawLines = rawText
		? rawText
				.replace(/\n{3,}/g, "\n\n")
				.split("\n")
				.map((l) => l.trimEnd())
				.filter((l) => l.length > 0)
		: [];

	const limit = live ? 12 : Number.POSITIVE_INFINITY;
	const clipped = rawLines.length > limit;
	const visible = clipped ? rawLines.slice(-limit) : rawLines;

	if (visible.length === 0) {
		const liveHead = live
			? `${liveBeacon} ${renderShimmerLabel("Thinking…", animationTimeMs, "thinking", theme)}${duration ? paintFg(` · ${duration}`, theme.textDim) : ""}${paintFg(" ▾", theme.textDim)}`
			: `${paintFg("+", theme.accentThinking)} ${paintFgBold(settledLabel, theme.accentThinking)}${duration ? paintFg(` · ${duration}`, theme.textDim) : ""}`;
		out.push(paintCardRow(liveHead, width, theme.canvasBg, theme.canvasBg, 2, rail));
		return out;
	}

	const head = live
		? `${liveBeacon} ${renderShimmerLabel("Thinking", animationTimeMs, "thinking", theme)}${duration ? paintFg(` · ${duration}`, theme.textDim) : ""}${paintFg(" ▾", theme.textDim)}`
		: `${paintFg("+", theme.accentThinking)} ${paintFgBold(settledLabel, theme.accentThinking)}${duration ? paintFg(` · ${duration}`, theme.textDim) : ""}${paintFg(" ▾", theme.textDim)}`;
	out.push(paintCardRow(head, width, theme.canvasBg, theme.canvasBg, 2, rail));
	for (const ln of visible) {
		const styled = styleReasoningLine(ln, theme);
		for (const wrapped of wrapLine(styled, contentW)) {
			out.push(paintCardRow(clipAnsi(wrapped, contentW), width, theme.canvasBg, theme.canvasBg, 2, rail));
		}
	}
	return out;
}

/** Active Braille spinner frame synced to the TUI3 animation clock. */
export function brailleSpinnerGlyph(themeName: string, timeMs: number): string {
	const frames = spinnerFrames(themeName);
	const idx = Math.floor(Math.max(0, timeMs) / BRAILLE_SPINNER_TICK_MS) % frames.length;
	return frames[idx] ?? "⠋";
}

/** Compact Knight-Rider light bar + activity verb rendered above the prompt box. */
export function renderTui3ActivityStatus(options: {
	busy: boolean;
	elapsedMs: number;
	animationTimeMs: number;
	verb: string;
	target?: string;
	detailCounts?: string;
	mode: ThoughtMode;
	stalled?: boolean;
	stallHint?: string;
	width: number;
	theme: Tui3Theme;
}): string[] {
	const {
		busy,
		elapsedMs,
		animationTimeMs,
		verb,
		target,
		detailCounts,
		mode,
		stalled,
		stallHint,
		width,
		theme,
	} = options;
	if (!busy || width <= 0) return [];
	const effectiveMode: ThoughtMode = stalled ? "recovering" : mode;
	const scanner = renderThoughtScannerBar(animationTimeMs, effectiveMode, theme, 8);
	const secText =
		elapsedMs < 60_000
			? `${(elapsedMs / 1000).toFixed(1)}s`
			: `${Math.floor(elapsedMs / 60_000)}:${String(Math.floor((elapsedMs % 60_000) / 1000)).padStart(2, "0")}`;

	const verbStyled = renderShimmerLabel(verb, animationTimeMs, effectiveMode, theme);
	const targetStyled = target ? ` ${paintFg(target, theme.textMuted)}` : "";
	const countStyled = detailCounts ? ` ${paintFg(`· ${detailCounts}`, theme.textDim)}` : "";
	const stallStyled = stallHint ? ` ${paintFg(`· ${stallHint}`, theme.accentWarning)}` : "";
	const right = `${paintFg(secText, theme.textDim)}  ${paintFg("esc", theme.textPrimary)} ${paintFg("interrupt", theme.textMuted)}  `;

	const innerW = Math.max(8, width - 4);
	const leftBodyBudget = Math.max(8, innerW - visibleWidth(scanner) - visibleWidth(right) - 4);
	const leftBody = clipAnsi(`${verbStyled}${targetStyled}${countStyled}${stallStyled}`, leftBodyBudget);
	const left = `   ${scanner} ${leftBody}`;
	const gap = Math.max(1, width - visibleWidth(left) - visibleWidth(right));
	return [
		paintSurfaceBand(`${left}${" ".repeat(gap)}${right}`, width, theme.canvasBg),
	];
}

export { paintFgBold };
