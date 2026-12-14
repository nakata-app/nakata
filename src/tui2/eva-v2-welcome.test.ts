import { describe, expect, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { getTheme } from "./shared/theme.ts";
import { renderEvaWelcome } from "./view-welcome.ts";

const plain = (lines: string[]) => lines.map(stripVTControlCharacters).join("\n");

function frame(themeName: string, width: number, timeMs: number): string[] {
	return renderEvaWelcome(width, getTheme(themeName), "glm-5.3", "/tmp/x", undefined, timeMs);
}

describe("eva-v2 welcome animation", () => {
	test("v1 stays byte-identical across time except for its existing blink", () => {
		// v1's animated pieces are the MAGI ring and the WARNING band blink only:
		// the hazard chevron, hex grid and sync line must not move.
		const a = frame("eva", 100, 0);
		const b = frame("eva", 100, 1200);
		const hazardRow = (lines: string[]) =>
			lines.find((l) => stripVTControlCharacters(l).includes("◢")) ?? "";
		expect(stripVTControlCharacters(hazardRow(a))).toBe(
			stripVTControlCharacters(hazardRow(b)),
		);
		expect(plain(a)).toContain("⬡"); // hex grid ground survives
		expect(plain(a)).toContain("SYNC RATE NOMINAL"); // no live figure in v1
		expect(plain(a)).not.toContain("▒");
	});

	test("v2 animates: scanline, hazard chevron and sync telemetry all advance", () => {
		const a = frame("eva-v2", 100, 0);
		const b = frame("eva-v2", 100, 1650); // 1650/150 = 11 → odd shift
		const syncOf = (lines: string[]) =>
			stripVTControlCharacters(lines.find((l) => l.includes("SYNC RATE")) ?? "");
		expect(syncOf(a)).not.toBe(syncOf(b)); // live percentage
		expect(syncOf(a)).toMatch(/SYNC RATE \d{2}\.\d% NOMINAL/);
		const scanOf = (lines: string[]) =>
			stripVTControlCharacters(lines.find((l) => l.includes("▒")) ?? "");
		expect(scanOf(a)).not.toBe(scanOf(b)); // CRT scanline sweeps
		const hazardOf = (lines: string[]) =>
			stripVTControlCharacters(lines.find((l) => l.includes("◢") || l.includes("◣")) ?? "");
		expect(hazardOf(a)).not.toBe(hazardOf(b)); // chevron pattern shifts
		expect(plain(a)).not.toContain("⬡"); // hex ground replaced, not added
	});

	test("v2 is deterministic for a fixed clock and keeps v1's row budget", () => {
		const first = frame("eva-v2", 100, 900);
		const second = frame("eva-v2", 100, 900);
		expect(plain(first)).toBe(plain(second));
		// Same row count as v1: the animation is in-place, never a taller screen.
		expect(first).toHaveLength(frame("eva", 100, 900).length);
	});

	test("v2 MAGI ring counter-rotates against v1 at the same clock", () => {
		const brailleRows = (lines: string[]) =>
			lines
				.map(stripVTControlCharacters)
				.filter((l) => /[\u2800-\u28ff]/.test(l));
		const v1 = brailleRows(frame("eva", 100, 800));
		const v2 = brailleRows(frame("eva-v2", 100, 800));
		expect(v1.length).toBeGreaterThan(0);
		expect(v2.length).toBe(v1.length); // same ring size, opposite direction
		expect(v2).not.toEqual(v1);
	});

	test("both variants still carry the NERV welcome contract", () => {
		for (const themeName of ["eva", "eva-v2"]) {
			const text = plain(frame(themeName, 100, 0));
			expect(text).toContain("NERV — MAGI SYSTEM");
			expect(text).toContain("TOKYO-3");
			expect(text).toContain("EVANGELION UNIT-01");
			expect(text).toContain("PATTERN BLUE");
			expect(text).toContain("Type a message to start");
		}
	});

	test("narrow terminals do not throw and stay within v1 row budget", () => {
		const v1 = frame("eva", 24, 300);
		const v2 = frame("eva-v2", 24, 300);
		expect(v2).toHaveLength(v1.length);
	});
});
