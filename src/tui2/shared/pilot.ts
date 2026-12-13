// Animated welcome hero. The sprite is a palette-indexed pixel map rendered with
// quadrant blocks (two colours per cell). Motion is cheap and deterministic in
// the clock value: a bright band sweeps up the armour, the eye beams pulse
// longer and shorter, and the whole figure breathes by half a cell. Cell
// geometry is built once per (beam length, breathing offset) variant; only
// colours are recomputed per frame.
import { PILOT_GRID, PILOT_PALETTE } from "./assets/pilot-sprite.ts";

export const PILOT_WIDTH = 30;
export const PILOT_HEIGHT = 16;

const QUADRANTS = " ▘▝▀▖▌▞▛▗▚▐▜▄▙▟█";
const SRC_COLS = PILOT_GRID[0]!.length;
const NONE = -1;

type Rgb = readonly [number, number, number];
interface Cell {
	mask: number; // bit0 TL, bit1 TR, bit2 BL, bit3 BR drawn in colour `a`
	a: number; // palette index of the drawn quadrants, NONE for an empty cell
	b: number; // palette index of the rest, NONE leaves the terminal background
}

const SOURCE: number[][] = PILOT_GRID.map((row) =>
	Array.from(row, (ch) => (ch === "." ? NONE : Number.parseInt(ch, 36))),
);

// Bright palette entries: yellow, orange, light orange, hot orange (glints) and
// the reds that take a weaker share of the sweep.
const HOT = new Set([1, 4, 12, 16, 19, 20]);
const WARM = new Set([2, 7]);
const GLINT: Rgb = [255, 252, 235];

// The eye beams are the warm pixels that stick out to either side of the head on
// these sub-pixel rows. `reach` is the distance from the head edge.
const BEAM_ROWS = [8, 9, 10, 11];
const LEFT_EDGE = 12;
const RIGHT_EDGE = 47;
const BEAM_FULL = Infinity;
const BEAM_MID = 6;
const BEAM_SHORT = 3;

function beamReach(row: number, col: number, index: number): number | null {
	if (!BEAM_ROWS.includes(row) || !HOT.has(index)) return null;
	if (col <= LEFT_EDGE) return LEFT_EDGE - col;
	if (col >= RIGHT_EDGE) return col - RIGHT_EDGE;
	return null;
}

function dist(i: number, j: number): number {
	const p = PILOT_PALETTE[i]!;
	const q = PILOT_PALETTE[j]!;
	return Math.abs(p[0] - q[0]) + Math.abs(p[1] - q[1]) + Math.abs(p[2] - q[2]);
}

function buildCells(beamCut: number, offset: number): Cell[][] {
	const sub: number[][] = Array.from({ length: PILOT_HEIGHT * 2 }, () => new Array<number>(SRC_COLS).fill(NONE));
	for (let r = 0; r < SOURCE.length; r++) {
		const y = r + offset;
		if (y >= sub.length) continue;
		for (let c = 0; c < SRC_COLS; c++) {
			const v = SOURCE[r]![c]!;
			if (v === NONE) continue;
			const reach = beamReach(r, c, v);
			if (reach !== null && reach >= beamCut) continue;
			sub[y]![c] = v;
		}
	}
	const cells: Cell[][] = [];
	for (let cy = 0; cy < PILOT_HEIGHT; cy++) {
		const row: Cell[] = [];
		for (let cx = 0; cx < PILOT_WIDTH; cx++) {
			const pts = [sub[2 * cy]![2 * cx]!, sub[2 * cy]![2 * cx + 1]!, sub[2 * cy + 1]![2 * cx]!, sub[2 * cy + 1]![2 * cx + 1]!];
			const opaque = pts.filter((p) => p !== NONE);
			if (opaque.length === 0) {
				row.push({ mask: 0, a: NONE, b: NONE });
				continue;
			}
			const counts = new Map<number, number>();
			for (const p of opaque) counts.set(p, (counts.get(p) ?? 0) + 1);
			const ranked = [...counts.entries()].sort((x, y) => y[1] - x[1]);
			const a = ranked[0]![0];
			if (opaque.length < 4) {
				// Partly transparent: draw only the opaque quadrants in the dominant colour.
				let mask = 0;
				pts.forEach((p, i) => { if (p !== NONE) mask |= 1 << i; });
				row.push({ mask, a, b: NONE });
				continue;
			}
			const other = ranked.find(([k]) => k !== a);
			if (!other) {
				row.push({ mask: 15, a, b: a });
				continue;
			}
			const b = other[0];
			let mask = 0;
			pts.forEach((p, i) => {
				if (p === a || (p !== b && dist(p, a) <= dist(p, b))) mask |= 1 << i;
			});
			row.push({ mask, a, b });
		}
		cells.push(row);
	}
	return cells;
}

const variants = new Map<string, Cell[][]>();
function variant(beamCut: number, offset: number): Cell[][] {
	const key = `${beamCut}:${offset}`;
	let cells = variants.get(key);
	if (!cells) {
		cells = buildCells(beamCut, offset);
		variants.set(key, cells);
	}
	return cells;
}

/** Beam length over a 2s cycle: full, shortening, short, growing back. */
function beamCutAt(timeMs: number): number {
	const t = ((timeMs % 2000) + 2000) % 2000;
	if (t < 1100) return BEAM_FULL;
	if (t < 1250) return BEAM_MID;
	if (t < 1450) return BEAM_SHORT;
	if (t < 1600) return BEAM_MID;
	return BEAM_FULL;
}

/** Breathing: sit half a cell lower for half of every 2.4s. */
function offsetAt(timeMs: number): number {
	return ((timeMs % 2400) + 2400) % 2400 >= 1200 ? 1 : 0;
}

function sweep(row: number, timeMs: number): number {
	const s = Math.sin(2 * Math.PI * (row / PILOT_HEIGHT + timeMs / 1700));
	return Math.max(0, s) ** 4;
}

function shade(index: number, row: number, timeMs: number): Rgb {
	const base = PILOT_PALETTE[index]!;
	const w = HOT.has(index) ? 0.75 : WARM.has(index) ? 0.25 : 0;
	if (w === 0) return base;
	const k = sweep(row, timeMs) * w;
	if (k < 0.02) return base;
	return [
		Math.round(base[0] + (GLINT[0] - base[0]) * k),
		Math.round(base[1] + (GLINT[1] - base[1]) * k),
		Math.round(base[2] + (GLINT[2] - base[2]) * k),
	];
}

const fgSeq = (c: Rgb): string => `\x1b[38;2;${c[0]};${c[1]};${c[2]}m`;
const bgSeq = (c: Rgb): string => `\x1b[48;2;${c[0]};${c[1]};${c[2]}m`;

/** The hero as PILOT_HEIGHT truecolor lines, each exactly PILOT_WIDTH cells wide. */
export function pilotLines(timeMs: number): string[] {
	const cells = variant(beamCutAt(timeMs), offsetAt(timeMs));
	return cells.map((row, cy) => {
		let line = "";
		let fg = "";
		let bg = "";
		for (const cell of row) {
			if (cell.a === NONE) {
				if (bg !== "\x1b[49m" && bg !== "") {
					line += "\x1b[49m";
					bg = "\x1b[49m";
				}
				line += " ";
				continue;
			}
			const nextFg = fgSeq(shade(cell.a, cy, timeMs));
			const nextBg = cell.b === NONE ? "\x1b[49m" : bgSeq(shade(cell.b, cy, timeMs));
			if (nextFg !== fg) {
				line += nextFg;
				fg = nextFg;
			}
			if (nextBg !== bg) {
				line += nextBg;
				bg = nextBg;
			}
			line += QUADRANTS[cell.mask]!;
		}
		return `${line}\x1b[0m`;
	});
}
