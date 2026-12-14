// Pure ANSI view for the terminal workbench WORKTREE panel. Same immediate-mode
// contract as board-view.ts / git-view.ts: bounded state → coloured lines. Shows
// each worktree with its branch, a main/linked marker, and lock/detached hints,
// plus a focus caret. The board TUI wires create/remove keys to worktrees.ts.

import { paint, paintBold, RESET } from "../tui2/shared/paint.ts";
import { ansiVisibleWidth } from "../tui2/markdown.ts";
import type { Worktree } from "./worktrees.ts";

export interface WorktreesViewState {
	worktrees: Worktree[];
	/** Index of the focused worktree; -1 = none. */
	focus: number;
	/** Non-null while a new-worktree name is being typed on the status line. */
	createPrompt?: string;
	message?: string;
	width: number;
	height: number;
}

const C = {
	brand: "#a78bfa",
	rule: "#30323a",
	dim: "#777d8c",
	muted: "#9297a5",
	main: "#71d69a",
	linked: "#67b8ff",
	locked: "#eec06e",
	detached: "#ff8d98",
	focus: "#f2f3f5",
} as const;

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
	if (used === width && width > 0) out = `${out.slice(0, -1)}…`;
	return out + RESET;
}

function truncatePlain(text: string, width: number): string {
	if (text.length <= width) return text;
	return width > 1 ? `${text.slice(0, width - 1)}…` : text.slice(0, Math.max(0, width));
}

/** Short, readable name for a worktree row: the last path segment. */
function shortName(path: string): string {
	const parts = path.replace(/\/+$/, "").split("/");
	return parts[parts.length - 1] || path;
}

export function worktreesLines(state: WorktreesViewState): string[] {
	const lines: string[] = [];
	const width = Math.max(40, state.width);
	const height = Math.max(10, state.height);
	const inner = width - 2;

	const wtHead = paintBold(" worktrees", C.brand);
	const wtHint = paint("   (n)ew (x)remove (r)efresh (g)it (b)oard", C.dim);
	const wtFull = wtHead + wtHint;
	lines.push(ansiVisibleWidth(wtFull) <= inner ? wtFull : truncateAnsi(wtHead, inner));
	lines.push(paint("─".repeat(inner), C.rule));

	const bodyHeight = height - 4;
	if (state.worktrees.length === 0) {
		lines.push(paint("  no worktrees", C.muted));
	} else {
		state.worktrees.slice(0, bodyHeight).forEach((wt, index) => {
			const focused = index === state.focus;
			const caret = focused ? paintBold("› ", C.focus) : "  ";
			const marker = wt.main ? paint("●", C.main) : paint("○", C.linked);
			const branch = wt.detached
				? paint("(detached)", C.detached)
				: paint(wt.branch ?? "?", wt.main ? C.main : C.linked);
			const tags: string[] = [];
			if (wt.main) tags.push(paint("main", C.dim));
			if (wt.locked) tags.push(paint("locked", C.locked));
			const tagStr = tags.length ? paint(`  [${tags.map((t) => t).join(" ")}]`, C.dim) : "";
			const name = shortName(wt.path);
			lines.push(truncateAnsi(`${caret}${marker} ${paintBold(name, C.focus)}  ${branch}${tagStr}`, inner));
		});
		if (state.worktrees.length > bodyHeight) {
			lines.push(paint(`  … ${state.worktrees.length - bodyHeight} more`, C.dim));
		}
	}

	lines.push(paint("─".repeat(inner), C.rule));
	if (state.createPrompt !== undefined) {
		lines.push(
			paintBold(" new worktree: ", C.brand) +
				paint(truncatePlain(state.createPrompt, inner - 16), C.focus),
		);
	} else if (state.message) {
		lines.push(`${paint(" ● ", C.brand)}${truncatePlain(state.message, inner - 6)}`);
	} else {
		const linked = state.worktrees.filter((w) => !w.main).length;
		lines.push(paint(` ${state.worktrees.length} worktrees · ${linked} linked`, C.muted));
	}
	return lines;
}
