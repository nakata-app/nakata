// Pure ANSI view layer for the terminal workbench GIT panel. Same immediate-mode
// contract as board-view.ts: a function from bounded state to coloured lines,
// no React/Ink. Renders the branch header, ahead/behind, and a staged/unstaged
// file list with focus + a per-file staged badge. The board TUI wires key input
// (stage/unstage/commit) to git-actions and passes the resulting GitStatus here.

import { paint, paintBold, RESET } from "../tui2/shared/paint.ts";
import { ansiVisibleWidth } from "../tui2/markdown.ts";
import type { GitStatus } from "./git-actions.ts";

export interface GitViewState {
	status: GitStatus;
	/** Index into the flattened file list; -1 = none focused. */
	focusFile: number;
	/** Set while a commit message is being composed on the status line. */
	commitPrompt?: { message: string };
	message?: string;
	width: number;
	height: number;
}

const C = {
	brand: "#a78bfa",
	rule: "#30323a",
	dim: "#777d8c",
	muted: "#9297a5",
	staged: "#71d69a", // green — in the index
	unstaged: "#eec06e", // amber — working tree only
	untracked: "#67b8ff", // blue — new file
	focus: "#f2f3f5",
	ahead: "#71d69a",
	behind: "#ff8d98",
} as const;

/** ANSI-aware pad to exactly `width` visible cells (escape codes are 0-width). */
function padEndVisible(text: string, width: number): string {
	const visible = ansiVisibleWidth(text);
	if (visible >= width) return truncateAnsi(text, width);
	return text + " ".repeat(width - visible);
}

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

/** Per-file leading badge: ● staged (green), ○ unstaged (amber), + untracked. */
function fileBadge(file: GitStatus["files"][number]): string {
	if (file.code === "??") return paint("+", C.untracked);
	if (file.staged && file.unstaged) return paint("◐", C.unstaged); // partially staged
	if (file.staged) return paint("●", C.staged);
	return paint("○", C.unstaged);
}

export function gitLines(state: GitViewState): string[] {
	const lines: string[] = [];
	const width = Math.max(40, state.width);
	const height = Math.max(10, state.height);
	const inner = width - 2;
	const { status } = state;

	// Header: branch + ahead/behind + key hints.
	const branch = status.branch ?? "(detached)";
	const tracking: string[] = [];
	if (status.ahead > 0) tracking.push(paint(`↑${status.ahead}`, C.ahead));
	if (status.behind > 0) tracking.push(paint(`↓${status.behind}`, C.behind));
	// Build the header, then drop the key-hint suffix on a narrow terminal so the
	// branch + ahead/behind always fit. truncateAnsi is the final backstop.
	const headBase = `${paintBold(" git", C.brand)}  ${paintBold(branch, C.focus)}${
		tracking.length ? `  ${tracking.join(" ")}` : ""
	}`;
	const hint = paint("   (s)tage (u)nstage (c)ommit (r)efresh", C.dim);
	const withHint = headBase + hint;
	const header =
		ansiVisibleWidth(withHint) <= inner ? withHint : truncateAnsi(headBase, inner);
	lines.push(truncateAnsi(header, inner));
	lines.push(paint("─".repeat(inner), C.rule));

	// File list.
	const bodyHeight = height - 4;
	if (status.clean) {
		lines.push(paint("  working tree clean — nothing to commit", C.muted));
	} else {
		const staged = status.files.filter((f) => f.staged);
		const rest = status.files.filter((f) => !f.staged);
		const ordered = [...staged, ...rest]; // staged first, like `git status`
		const visibleRows = Math.max(0, bodyHeight - (ordered.length > bodyHeight ? 1 : 0));
		ordered.slice(0, visibleRows).forEach((file, index) => {
			const focused = index === state.focusFile;
			const caret = focused ? paintBold("› ", C.focus) : "  ";
			const name = padEndVisible(file.path, inner - 4);
			lines.push(`${caret}${fileBadge(file)} ${name}`);
		});
		if (ordered.length > visibleRows) {
			lines.push(paint(`  … ${ordered.length - visibleRows} more`, C.dim));
		}
	}

	// Status line: commit prompt, transient message, or a legend.
	lines.push(paint("─".repeat(inner), C.rule));
	if (state.commitPrompt) {
		lines.push(
			paintBold(" commit: ", C.brand) +
				paint(truncatePlain(state.commitPrompt.message, inner - 12), C.focus),
		);
	} else if (state.message) {
		lines.push(`${paint(" ● ", C.brand)}${truncatePlain(state.message, inner - 6)}`);
	} else {
		const stagedCount = status.files.filter((f) => f.staged).length;
		lines.push(
			paint(` ${status.files.length} changed · ${stagedCount} staged`, C.muted),
		);
	}
	return lines;
}

function truncatePlain(text: string, width: number): string {
	if (text.length <= width) return text;
	return width > 1 ? `${text.slice(0, width - 1)}…` : text.slice(0, Math.max(0, width));
}
