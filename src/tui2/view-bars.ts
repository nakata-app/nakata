// Gauge bars shared by the status bar and the pikachu welcome screen.

import { paint } from "./shared/paint.ts";
import type { Theme } from "./shared/theme.ts";

const BAR_BLOCKS = [" ", "▏", "▎", "▍", "▌", "▋", "▊", "▉", "█"];

/** Traffic-light gradient for the context bar: green → amber → red. */
export function barColor(pct: number): string {
	if (pct >= 80) return "rgb(235,75,75)";
	if (pct >= 60) return "rgb(230,180,60)";
	return "rgb(90,200,120)";
}

export function progressBar(pct: number, width = 8): string {
	const clamped = Math.max(0, Math.min(100, pct));
	const cells = (clamped / 100) * width;
	const full = Math.floor(cells);
	const partial = Math.round((cells - full) * 8);
	let bar = "█".repeat(full);
	if (full < width && partial > 0) bar += BAR_BLOCKS[partial];
	// The empty tail is visible (░) so the bar reads as a gauge, not a blob.
	const tail = "░".repeat(Math.max(0, width - bar.length));
	return `${paint(bar, barColor(clamped))}${paint(tail, "rgb(70,70,70)")}`;
}

/** Demo-style NERV sync gauge (eva-tui-demo.py): wide █/░ bar, alert red above
 * 60%, amber below, dim tail, colored percentage. No pilot names — a single
 * anonymous sync readout. */
export function evaBar(pct: number, width: number, theme: Theme): string {
	const clamped = Math.max(0, Math.min(100, pct));
	const cells = (clamped / 100) * width;
	const full = Math.floor(cells);
	const partial = Math.round((cells - full) * 8);
	let bar = "█".repeat(full);
	if (full < width && partial > 0) bar += BAR_BLOCKS[partial];
	const tail = "░".repeat(Math.max(0, width - bar.length));
	const color = clamped > 60 ? theme.toolError : theme.header;
	return `${paint(bar, color)}${paint(tail, theme.toolDiffContext)} ${paint(`${clamped.toFixed(1)}%`, color)}`;
}

/** Pokemon style HP gauge: volt yellow fill, dim tail, red HP tag. */
export function pikachuHpBar(pct: number, width: number, theme: Theme): string {
	const clamped = Math.max(0, Math.min(100, pct));
	const cells = (clamped / 100) * width;
	const full = Math.floor(cells);
	const bar = "█".repeat(full);
	const tail = "░".repeat(Math.max(0, width - bar.length));
	const color = clamped > 50 ? theme.header : theme.toolError;
	return `${paint("HP", theme.toolError)} ${paint(bar, color)}${paint(tail, theme.toolDiffContext ?? theme.system)} ${paint(`${Math.round(clamped)}%`, color)}`;
}
