// Pure ANSI view for the workbench FILES pane — the right column of the
// multi-session workbench. Lists changed files with a status marker and, below
// a divider, previews the selected file's diff (added/removed lines coloured).
// Same immediate-mode contract as the other views: bounded state -> lines.

import { paint, paintBold, RESET } from "../tui2/shared/paint.ts";
import { ansiVisibleWidth } from "../tui2/markdown.ts";
import type { WorkbenchChange, WorkbenchDiff } from "./snapshot.ts";

export interface FilesViewState {
	changes: WorkbenchChange[];
	diff: WorkbenchDiff;
	/** Index of the focused file; -1 = none. */
	focus: number;
	message?: string;
	width: number;
	height: number;
}

const C = {
	brand: "#a78bfa",
	rule: "#30323a",
	dim: "#777d8c",
	muted: "#9297a5",
	add: "#71d69a",
	del: "#ff8d98",
	hunk: "#67b8ff",
	tracked: "#eec06e",
	untracked: "#67b8ff",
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

/** Colour one diff line by its leading marker (+ added, - removed, @@ hunk). */
function paintDiffLine(line: string, width: number): string {
	const clipped = line.length > width ? line.slice(0, width) : line;
	if (clipped.startsWith("+") && !clipped.startsWith("+++")) return paint(clipped, C.add);
	if (clipped.startsWith("-") && !clipped.startsWith("---")) return paint(clipped, C.del);
	if (clipped.startsWith("@@")) return paint(clipped, C.hunk);
	return paint(clipped, C.dim);
}

export function filesLines(state: FilesViewState): string[] {
	const lines: string[] = [];
	const width = Math.max(40, state.width);
	const height = Math.max(12, state.height);
	const inner = width - 2;

	// Header.
	const head = paintBold(" files", C.brand);
	const count = paint(`  ${state.changes.length} changed`, C.muted);
	const hint = paint("   (↑↓)file (r)efresh (b)oard", C.dim);
	const full = head + count + hint;
	lines.push(ansiVisibleWidth(full) <= inner ? full : truncateAnsi(head + count, inner));
	lines.push(paint("─".repeat(inner), C.rule));

	// File list takes the top ~40% of the body; diff preview the rest.
	const body = height - 4;
	const listHeight = Math.max(3, Math.min(state.changes.length + 1, Math.floor(body * 0.4)));
	if (state.changes.length === 0) {
		lines.push(paint("  working tree clean", C.muted));
	} else {
		state.changes.slice(0, listHeight).forEach((c, index) => {
			const focused = index === state.focus;
			const caret = focused ? paintBold("› ", C.focus) : "  ";
			const marker = c.tracked ? paint(c.status.trim() || "M", C.tracked) : paint("?", C.untracked);
			lines.push(truncateAnsi(`${caret}${marker} ${paint(c.path, focused ? C.focus : C.muted)}`, inner));
		});
		if (state.changes.length > listHeight) {
			lines.push(paint(`  … ${state.changes.length - listHeight} more`, C.dim));
		}
	}

	// Diff preview: extract only the visible lines without splitting a huge diff.
	lines.push(paint("─".repeat(inner), C.rule));
	if (state.diff.path) lines.push(paint(` ${state.diff.path}`, C.hunk));
	const diffHeight = Math.max(0, height - lines.length - 1);
	const content = state.diff.content;
	let pos = 0;
	for (let count = 0; count < diffHeight && pos <= content.length; count += 1) {
		const nl = content.indexOf("\n", pos);
		const dl = nl === -1 ? content.slice(pos) : content.slice(pos, nl);
		lines.push(paintDiffLine(dl, inner));
		if (nl === -1) break;
		pos = nl + 1;
	}
	if (state.diff.truncated) lines.push(paint(" … (diff truncated)", C.dim));
	if (state.message) lines.push(`${paint(" ● ", C.brand)}${state.message.slice(0, inner - 4)}`);
	return lines;
}
