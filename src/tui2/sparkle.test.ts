import { expect, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { sparkleLines, ultraComposerBackground } from "./sparkle.ts";

const blank = [" ".repeat(100), " ".repeat(100), " ".repeat(100)];
const gray = [180, 180, 180] as const;
const colors = (lines: string[]) => [...lines.join("\n").matchAll(/\x1b\[38;2;(\d+);(\d+);(\d+)m/g)].map(match => match.slice(1).map(Number));

test("welcome keeps its supplied gray palette unless color cycling is enabled", () => {
	for (const time of [0, 1200, 4000, 8000]) {
		const frame = sparkleLines(blank, 100, time, gray, "rgb(0,0,0)");
		expect(colors(frame).length).toBeGreaterThan(0);
		for (const [r, g, b] of colors(frame)) {
			expect(r).toBe(g);
			expect(g).toBe(b);
		}
	}
});

test("color cycling changes warm hues without moving dots or covering content", () => {
	const lines = [blank[0]!, `hello █ world${" ".repeat(87)}`, blank[2]!];
	const ratios: number[] = [];
	for (const time of [0, 4000, 8000]) {
		const ordinary = sparkleLines(lines, 100, time, gray, "rgb(0,0,0)");
		const cycling = sparkleLines(lines, 100, time, gray, "rgb(0,0,0)", true);
		expect(cycling.map(stripVTControlCharacters)).toEqual(ordinary.map(stripVTControlCharacters));
		expect(stripVTControlCharacters(cycling[1]!)).toStartWith("hello █ world");
		const bright = colors(cycling).filter(([r]) => r! > 60);
		expect(bright.length).toBeGreaterThan(0);
		for (const [r, g, b] of bright) {
			expect(r!).toBeGreaterThan(g!);
			expect(g!).toBeGreaterThan(b!);
		}
		ratios.push(bright.reduce((sum, [r, g]) => sum + g! / r!, 0) / bright.length);
		expect(cycling).toEqual(sparkleLines(lines, 100, time, gray, "rgb(0,0,0)", true));
	}
	expect(Math.max(...ratios) - Math.min(...ratios)).toBeGreaterThan(0.2);
});

test("transparent sprite cells take the canvas background, not the terminal default", () => {
	const sprite = `\x1b[38;2;200;50;50m\x1b[49m▐\x1b[48;2;200;50;50m█\x1b[49m  ${" ".repeat(96)}`;
	const [line] = sparkleLines([sprite], 100, 0, gray, "rgb(15,17,22)");
	expect(line).not.toContain("\x1b[49m");
	expect(line!.split("\x1b[48;2;15;17;22m").length).toBeGreaterThan(2);
});

test("ultrathink background breathes through the original violet range", () => {
	expect(ultraComposerBackground(-100)).toBe("rgb(38,18,58)");
	expect(ultraComposerBackground(0)).toBe("rgb(38,18,58)");
	expect(ultraComposerBackground(2000)).toBe("rgb(44,21,66)");
	expect(ultraComposerBackground(4000)).toBe("rgb(50,24,74)");
	expect(ultraComposerBackground(8000)).toBe(ultraComposerBackground(0));
});
