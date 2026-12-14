import { stripVTControlCharacters } from "node:util";
import { stringWidth } from "bun";
import { RESET } from "./shared/paint.ts";

// Visual reference: an external CLI's chat composer sparkle. Single Braille
// dots, coordinate-seeded pulses, blended into the background.
const DOTS = ["⠁", "⠂", "⠄", "⠈", "⠐", "⠠", "⡀", "⢀"];
type Rgb = readonly [number, number, number];
const WARM_COLORS: readonly Rgb[] = [[230, 167, 90], [244, 120, 64], [244, 194, 110]];
type Particle = { x: number; period: number; phase: number; glyph: string };
const fields: { width: number; height: number; rows: Particle[][] }[] = [];

/** Keep the restored violet breath slow and independent of render frequency. */
export function ultraComposerBackground(timeMs: number): string {
	const breath = (1 - Math.cos(Math.max(0, timeMs) / 8000 * Math.PI * 2)) / 2;
	return `rgb(${Math.round(38 + 12 * breath)},${Math.round(18 + 6 * breath)},${Math.round(58 + 16 * breath)})`;
}

function field(width: number, height: number): Particle[][] {
	const cached = fields.find(f => f.width === width && f.height === height);
	if (cached) return cached.rows;
	const rows = Array.from({ length: height }, (_, y) => {
		const row: Particle[] = [];
		for (let x = 0; x < width; x++) {
			let hash = BigInt(y * 65537 + x);
			for (let round = 0; round < 2; round++) hash = BigInt.asUintN(64, (hash ^ (hash >> 16n)) * 0x45d9f3bn);
			hash ^= hash >> 16n;
			if (hash % 5n !== 0n) continue;
			row.push({ x, period: 4 + Number(hash % 31n) / 10, phase: Number(hash % 997n) / 997, glyph: DOTS[Number(hash / 161n % 8n)]! });
		}
		return row;
	});
	// Only composer + welcome need a field; resizing cannot grow this cache.
	if (fields.length === 2) fields.shift();
	fields.push({ width, height, rows });
	return rows;
}

export function sparkleLines(
	lines: string[], width: number, timeMs: number, foreground: Rgb, background: string,
	colorCycle = false,
): string[] {
	const match = /^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/.exec(background);
	if (!match || width <= 0) return lines;
	const bg = match.slice(1).map(Number);
	// Every row of the canvas gets the theme background. Previously only rows
	// carrying sparkle dots were tinted, so a blank row fell back to the
	// terminal's own background and the welcome screen looked half-painted.
	const bgStyle = `\x1b[48;2;${bg.join(";")}m`;
	const rows = field(width, lines.length);
	const time = Math.floor(Math.max(0, timeMs) / 150) * 0.15;
	let tint: readonly number[] = foreground;
	if (colorCycle) {
		const colorPosition = time / 4 % WARM_COLORS.length;
		const colorIndex = Math.floor(colorPosition);
		const from = WARM_COLORS[colorIndex]!;
		const to = WARM_COLORS[(colorIndex + 1) % WARM_COLORS.length]!;
		tint = from.map((channel, i) => channel + (to[i]! - channel) * (colorPosition - colorIndex));
	}
	return lines.map((line, y) => {
		const plain = stripVTControlCharacters(line);
		const first = plain.search(/\S/u);
		const protectedStart = first < 0 ? width : stringWidth(plain.slice(0, first));
		const protectedEnd = first < 0 ? 0 : stringWidth(plain.trimEnd());
		const dots = new Map<number, string>();
		for (const particle of rows[y]!) {
			if (particle.x >= protectedStart - 1 && particle.x <= protectedEnd) continue;
			const phase = (time / particle.period + particle.phase) % 1;
			const brightness = Math.sin(phase * Math.PI) ** 12 * 0.55;
			if (brightness < 0.04) continue;
			const rgb = tint.map((channel, i) => Math.round(bg[i]! + (channel - bg[i]!) * brightness));
			dots.set(particle.x, `\x1b[38;2;${rgb.join(";")}m${particle.glyph}`);
		}
		let col = 0;
		let style = bgStyle;
		let out = bgStyle;
		for (const token of line.split(/(\x1b\[[0-9;]*m)/g)) {
			if (token.startsWith("\x1b[")) {
				// Sprite art (the pilot hero) marks transparent cells with a
				// default-background reset; on the canvas that has to mean the theme
				// background, or the sprite sits in a terminal-black box.
				if (token === "\x1b[49m") {
					style += bgStyle;
					out += bgStyle;
					continue;
				}
				const isReset = token === RESET || token === "\x1b[m";
				style = isReset ? bgStyle : style + token;
				out += token;
				// A reset drops the canvas background along with the foreground, so
				// re-assert it and every remaining cell of the row stays on the
				// theme background instead of the terminal default.
				if (isReset) out += bgStyle;
				continue;
			}
			for (const char of token) {
				const dot = char === " " ? dots.get(col) : undefined;
				out += dot ? dot + RESET + style : char;
				col += stringWidth(char);
			}
		}
		while (col < width) {
			const dot = dots.get(col++);
			out += dot ? dot + RESET + style : " ";
		}
		return out + RESET;
	});
}
