// Pure ANSI view layer for the terminal kanban board. Immediate-mode like the
// core TUI: every frame re-derives the visible lines from bounded state. No
// React, no Ink, no reconciler — a function from state to coloured lines.
// All card text passes through sanitizeTerminalLine at the frame boundary
// (board-tui), so a task title can never inject escape sequences.

import { paint, paintBold, RESET } from "../tui2/shared/paint.ts";
import { ansiVisibleWidth } from "../tui2/markdown.ts";
import type { Board, BoardCard, BoardColumn } from "./board.ts";
import { BOARD_COLUMNS } from "./board.ts";

export interface BoardViewState {
	board: Board;
	/** Index into BOARD_COLUMNS; the focused column. */
	focusColumn: number;
	/** Index within the focused column's cards; -1 = none selected. */
	focusCard: number;
	message?: string;
	/** Set while a delegate prompt is being composed on the status line. */
	prompt?: { title: string };
	/** Set while a NEW TASK title is being typed (inline add editor). */
	addPrompt?: string;
	cwd: string;
	width: number;
	height: number;
}

const COLUMN_COLORS: Record<BoardColumn, string> = {
	backlog: "#9297a5",
	agent: "#67b8ff",
	review: "#eec06e",
	done: "#71d69a",
};

/** ANSI-aware pad: measures VISIBLE width (escape codes are zero-width) and
 * pads/truncates so every column segment occupies exactly `width` cells. */
function padEndVisible(text: string, width: number): string {
	const visible = ansiVisibleWidth(text);
	if (visible >= width) return truncateAnsi(text, width);
	return text + " ".repeat(width - visible);
}

/** Hard-cut `text` to at most `width` visible cells, keeping escape codes. */
function truncateAnsi(text: string, width: number): string {
	if (ansiVisibleWidth(text) <= width) return text;
	const tokens = text.split(/(\x1b\[[0-9;]*m)/g);
	let out = "";
	let used = 0;
	for (const token of tokens) {
		if (token.startsWith("\x1b[")) {
			out += token;
			continue;
		}
		for (const ch of token) {
			if (used + 1 > width) break;
			out += ch;
			used += 1;
		}
	}
	// Replace the last visible cell with the ellipsis when we actually cut.
	if (used === width && width > 0) out = out.slice(0, -1) + "…";
	return out + RESET;
}

export function boardLines(state: BoardViewState): string[] {
	const lines: string[] = [];
	const width = Math.max(40, state.width);
	const height = Math.max(10, state.height);
	const innerWidth = width - 2;

	// Header
	lines.push(
		paintBold(` svelka board`, "#a78bfa") +
			paint(`  ${state.cwd}`, "#9297a5") +
			paint(`   (a)dd (d)elegate (x)delete (c)lear-done · (s)essions (f)iles (g)it (w)orktrees · (q)uit`, "#777d8c"),
	);
	lines.push(paint("─".repeat(innerWidth), "#30323a"));

	// Columns laid out side by side.
	const columnWidth = Math.floor((innerWidth - (BOARD_COLUMNS.length - 1) * 3) / BOARD_COLUMNS.length);
	const bodyHeight = height - 6;
	const perColumnCards: BoardCard[][] = BOARD_COLUMNS.map((col) =>
		state.board.cards.filter((card) => card.column === col),
	);

	let maxRows = 0;
	const columnBlocks = BOARD_COLUMNS.map((col, columnIndex) => {
		const color = COLUMN_COLORS[col];
		const cards = perColumnCards[columnIndex];
		maxRows = Math.max(maxRows, cards.length);
		const focused = columnIndex === state.focusColumn;
		const head =
			(focused ? paintBold("▶ ", "#f2f3f5") : "  ") +
			paintBold(padEndVisible(col.toUpperCase(), columnWidth - 8), color) +
			paint(`(${cards.length})`, "#9297a5");
		const block: string[] = [head];
		block.push(paint("·".repeat(columnWidth), "#30323a"));
		cards.forEach((card, cardIndex) => {
			const isFocused = focused && cardIndex === state.focusCard;
			const badge =
				card.column === "agent"
					? paint("⟳", "#67b8ff")
					: card.outcome === "success"
						? paint("✓", "#71d69a")
						: card.outcome === "failed"
							? paint("✗", "#ff8d98")
							: card.outcome === "unknown"
								? paint("?", "#eec06e")
								: " ";
			const title = padEndVisible(card.title, columnWidth - 5);
			block.push((isFocused ? paintBold("› ", "#f2f3f5") : "  ") + title + " " + badge);
		});
		if (!cards.length) block.push(paint("  —", "#59606e"));
		return block;
	});

	for (let row = 0; row < Math.max(bodyHeight, maxRows); row += 1) {
		const segments = columnBlocks.map((block) => padEndVisible(block[row] ?? "", columnWidth));
		lines.push(segments.join(paint(" │ ", "#30323a")));
	}

	// Status line
	lines.push(paint("─".repeat(innerWidth), "#30323a"));
	const agentCount = perColumnCards[BOARD_COLUMNS.indexOf("agent")].length;
	const statusRight = paint(`${state.board.cards.length} cards · ${agentCount} running`, "#9297a5");
	if (state.addPrompt !== undefined) {
		lines.push(
			paintBold(` new task: `, "#a78bfa") +
				paint(truncatePlain(state.addPrompt, innerWidth - 28), "#f2f3f5") +
				paint("█", "#a78bfa") +
				paint("   (enter to add · esc to cancel)", "#59606e"),
		);
	} else if (state.prompt) {
		lines.push(
			paintBold(` delegate: `, "#a78bfa") +
				paint(truncatePlain(state.prompt.title, innerWidth - 30), "#f2f3f5") +
				statusRight,
		);
	} else if (state.message) {
		lines.push(`${paint(" ● ", "#a78bfa")}${truncatePlain(state.message, innerWidth - 20)}  ${statusRight}`);
	} else {
		lines.push(
			paint(" ↑↓/←→ move · enter focus card · a add · d delegate · x delete · q quit ", "#777d8c") +
				statusRight,
		);
	}
	return lines;
}

/** Plain-text cut for the single-line status area (no ANSI inside). */
function truncatePlain(text: string, width: number): string {
	if (text.length <= width) return text;
	return width > 1 ? `${text.slice(0, width - 1)}…` : text.slice(0, Math.max(0, width));
}
