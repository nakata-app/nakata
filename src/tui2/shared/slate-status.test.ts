// Slate's status spinner used a breathing dot ("· ∙ ● ∙"), which reads as
// FROZEN during long turns. This locks in that slate now uses a starry glyph
// that twinkles through distinct phases — and that every frame is a single-width
// glyph (so the status line, whose meta is right-aligned, never shifts).
import { describe, expect, it } from "bun:test";
import { stringWidth } from "../../termio/stringWidth.ts";
import { spinnerFrames, statusFrames } from "./App.tsx";

const STAR_GLYPHS = new Set(["\u2731", "\u2735", "\u2736", "\u2739"]);
const DOT_GLYPHS = new Set(["\u00b7", "\u2219", "\u25cf"]);

// The slate status line must never use a plain breathing dot (reads as FROZEN
// during long turns). Both a starry twinkle and a braille pulse satisfy that;
// the assertion accepts either live glyph family.
function isLiveGlyph(frame: string): boolean {
	if (STAR_GLYPHS.has(frame)) return true;
	const cp = frame.codePointAt(0)!;
	return cp >= 0x2801 && cp <= 0x28ff; // braille patterns
}

describe("slate status spinner (live, not a frozen dot)", () => {
	const frames = statusFrames("slate");

	it("uses a live glyph set, none of the old breathing-dot glyphs", () => {
		expect(frames.length).toBeGreaterThan(1);
		expect(frames.every(isLiveGlyph)).toBe(true);
		expect(frames.some((f) => DOT_GLYPHS.has(f))).toBe(false);
	});

	it("twinkles: more than one distinct phase", () => {
		expect(new Set(frames).size).toBeGreaterThan(1);
	});

	it("every frame is single-width so the status line never shifts", () => {
		for (const f of frames) expect(stringWidth(f)).toBe(1);
	});
});

describe("slate tool-card spinner (live, matches the status line)", () => {
	const frames = spinnerFrames("slate");

	it("uses a live glyph set, none of the old breathing-dot glyphs", () => {
		expect(frames.length).toBeGreaterThan(1);
		expect(frames.every(isLiveGlyph)).toBe(true);
		expect(frames.some((f) => DOT_GLYPHS.has(f))).toBe(false);
	});

	it("every frame is single-width so the tool card never shifts", () => {
		for (const f of frames) expect(stringWidth(f)).toBe(1);
	});
});
