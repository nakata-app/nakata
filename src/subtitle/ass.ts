/**
 * ASS (Advanced SubStation Alpha) writer, the "correct font" part of the
 * pipeline. SRT carries no styling; ASS embeds font family, size, color and
 * outline, and every serious player (VLC, mpv, IINA) honors it. Also the
 * burn-in input when libass is available.
 *
 * Only the writer lives here (we never need to read ASS); cue text braces
 * are sanitized because `{...}` is ASS override-tag syntax, dialogue that
 * contains literal braces must not be able to inject styling commands.
 *
 * Pure, zero deps.
 */

import type { Cue } from "./types.ts";

export interface AssStyle {
	fontName: string;
	fontSize: number;
	/** "#RRGGBB" hex. */
	primaryColor: string;
	/** Outline thickness in pixels (readability on busy footage). */
	outline: number;
	/** Vertical margin from the bottom edge. */
	marginV: number;
}

export const DEFAULT_ASS_STYLE: AssStyle = {
	fontName: "Helvetica Neue",
	fontSize: 48,
	primaryColor: "#FFFFFF",
	outline: 2,
	marginV: 40,
};

/** "#RRGGBB" → ASS "&H00BBGGRR" (BGR order!). Invalid input → opaque white. */
export function hexToAssColor(hex: string): string {
	const m = hex.trim().match(/^#?([0-9a-f]{6})$/i);
	if (!m) return "&H00FFFFFF";
	const v = m[1]!;
	const r = v.slice(0, 2);
	const g = v.slice(2, 4);
	const b = v.slice(4, 6);
	return `&H00${b}${g}${r}`.toUpperCase();
}

/** ms → ASS "H:MM:SS.cc" (centiseconds). Negative clamps to 0. */
export function formatAssTime(ms: number): string {
	const t = Math.max(0, Math.round(ms / 10)); // centiseconds
	const cs = t % 100;
	const totalS = Math.floor(t / 100);
	const s = totalS % 60;
	const m = Math.floor(totalS / 60) % 60;
	const h = Math.floor(totalS / 3600);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${h}:${pad(m)}:${pad(s)}.${pad(cs)}`;
}

/** Neutralize ASS override-tag syntax in dialogue text. */
export function sanitizeAssText(text: string): string {
	return text.replace(/\{/g, "(").replace(/\}/g, ")").replace(/\n/g, "\\N");
}

/** Serialize cues to a complete .ass document (time-ordered). */
export function toAss(cues: Cue[], style: Partial<AssStyle> = {}): string {
	const s = { ...DEFAULT_ASS_STYLE, ...style };
	const header = [
		"[Script Info]",
		"; svelka subtitle pipeline",
		"ScriptType: v4.00+",
		"WrapStyle: 0",
		"ScaledBorderAndShadow: yes",
		"PlayResX: 1920",
		"PlayResY: 1080",
		"",
		"[V4+ Styles]",
		"Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
		`Style: Default,${s.fontName},${s.fontSize},${hexToAssColor(s.primaryColor)},&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,${s.outline},0,2,60,60,${s.marginV},1`,
		"",
		"[Events]",
		"Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
	].join("\n");

	const events = cues
		.toSorted((a, b) => a.startMs - b.startMs)
		.map(
			(c) =>
				`Dialogue: 0,${formatAssTime(c.startMs)},${formatAssTime(c.endMs)},Default,,0,0,0,,${sanitizeAssText(c.text)}`,
		)
		.join("\n");

	return `${header}\n${events}\n`;
}
