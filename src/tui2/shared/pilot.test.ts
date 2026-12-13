import { describe, expect, test } from "bun:test";
import { ansiVisibleWidth } from "../markdown.ts";
import { PILOT_HEIGHT, PILOT_WIDTH, pilotLines } from "./pilot.ts";

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

describe("animated welcome hero", () => {
	test("is a fixed PILOT_HEIGHT x PILOT_WIDTH block of quadrant glyphs", () => {
		for (const t of [0, 700, 1300, 2500, 99_999]) {
			const lines = pilotLines(t);
			expect(lines).toHaveLength(PILOT_HEIGHT);
			for (const line of lines) {
				expect(ansiVisibleWidth(line)).toBe(PILOT_WIDTH);
				expect(strip(line)).toMatch(/^[ ▘▝▀▖▌▞▛▗▚▐▜▄▙▟█]+$/u);
				expect(line.endsWith("\x1b[0m")).toBe(true); // no colour bleeds into the text column
			}
		}
	});

	test("is deterministic in the clock value", () => {
		expect(pilotLines(1234)).toEqual(pilotLines(1234));
	});

	test("moves: the glint sweep, beam pulse and breathing all change the frame", () => {
		const frame = (t: number) => pilotLines(t).join("\n");
		// Glint sweep only (same beam length and breathing phase): colours differ.
		expect(frame(0)).not.toBe(frame(500));
		// Beam pulse: beams are shortened between 1100 and 1600 ms of the 2s cycle, so the
		// glyph layout (not just colours) differs from the full-length frame.
		expect(strip(frame(1300))).not.toBe(strip(frame(0)));
		// Breathing: the figure sits half a cell lower in the second half of the 2.4s cycle.
		expect(strip(frame(1300 + 0))).not.toBe(strip(frame(100)));
	});

	test("loops: the beam cycle repeats every 2s and breathing every 2.4s", () => {
		const layout = (t: number) => strip(pilotLines(t).join("\n"));
		expect(layout(100)).toBe(layout(100 + 12_000)); // lcm(2000, 2400) = 12000
	});
});
