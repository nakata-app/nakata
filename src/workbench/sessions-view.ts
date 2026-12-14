// Pure ANSI view for the workbench SESSIONS panel — the left column of Danny
// Postma's multi-session workbench, ported to the terminal. Lists the project's
// Svelka sessions with a live status dot (open = running, closed = idle), title,
// and a compact turns/changes line, plus a focus caret. Same immediate-mode
// contract as board-view.ts: bounded state -> coloured lines, no React.

import { paint, paintBold, RESET } from "../tui2/shared/paint.ts";
import { ansiVisibleWidth } from "../tui2/markdown.ts";
import type { WorkbenchSession } from "./snapshot.ts";

export interface SessionsViewState {
	sessions: WorkbenchSession[];
	/** Index of the focused session; -1 = none. */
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
	open: "#71d69a", // green — an open/running session
	closed: "#59606e", // grey — a closed/idle session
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

/** Status label for a session: running (open) vs idle (closed). */
function statusText(s: WorkbenchSession): string {
	return s.state === "open-record" ? "running" : "idle";
}

export function sessionsLines(state: SessionsViewState): string[] {
	const lines: string[] = [];
	const width = Math.max(40, state.width);
	const height = Math.max(10, state.height);
	const inner = width - 2;

	// Header + key hints.
	const head = paintBold(" sessions", C.brand);
	const hint = paint("   (enter)open (n)ew (r)efresh (b)oard (q)uit", C.dim);
	const full = head + hint;
	lines.push(ansiVisibleWidth(full) <= inner ? full : truncateAnsi(head, inner));
	lines.push(paint("─".repeat(inner), C.rule));

	const bodyHeight = height - 4;
	if (state.sessions.length === 0) {
		lines.push(paint("  no sessions yet — press (n) to start one", C.muted));
	} else {
		// Two rows per session (title line + meta line), so cap the count to fit.
		const maxSessions = Math.max(1, Math.floor(bodyHeight / 2));
		state.sessions.slice(0, maxSessions).forEach((s, index) => {
			const focused = index === state.focus;
			const running = s.state === "open-record";
			const dot = paint("●", running ? C.open : C.closed);
			const caret = focused ? paintBold("› ", C.focus) : "  ";
			const title = truncatePlain(s.title || "(untitled)", inner - 6);
			lines.push(truncateAnsi(`${caret}${dot} ${paintBold(title, focused ? C.focus : C.muted)}`, inner));
			// Meta: status · turns · changes.
			const meta = `${statusText(s)} · ${s.turns} turn${s.turns === 1 ? "" : "s"}${
				s.changedFiles > 0 ? ` · ${s.changedFiles} changed` : ""
			}`;
			lines.push(paint(`     ${meta}`, running ? C.open : C.dim));
		});
		if (state.sessions.length > maxSessions) {
			lines.push(paint(`  … ${state.sessions.length - maxSessions} more`, C.dim));
		}
	}

	lines.push(paint("─".repeat(inner), C.rule));
	if (state.message) {
		lines.push(`${paint(" ● ", C.brand)}${truncatePlain(state.message, inner - 6)}`);
	} else {
		const running = state.sessions.filter((s) => s.state === "open-record").length;
		lines.push(paint(` ${state.sessions.length} sessions · ${running} running`, C.muted));
	}
	return lines;
}
