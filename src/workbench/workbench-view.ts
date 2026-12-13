// Combined 3-column workbench layout: sessions | chat | files, side by side in
// one screen (the reference video's main view). Pure: it composes the existing
// per-panel renderers (sessionsLines/chatLines/filesLines) into fixed-width
// columns joined by vertical rules, so every panel keeps its own look and the
// combined view stays a thin layout layer with no duplicated rendering.

import { paint } from "../tui2/shared/paint.ts";
import { ansiVisibleWidth } from "../tui2/markdown.ts";
import { sessionsLines } from "./sessions-view.ts";
import { chatLines } from "./chat-view.ts";
import { filesLines } from "./files-view.ts";
import type { WorkbenchSession, WorkbenchChatMessage, WorkbenchChange, WorkbenchDiff } from "./snapshot.ts";

export type WorkbenchFocus = "sessions" | "chat" | "files";

export interface WorkbenchViewState {
	sessions: WorkbenchSession[];
	sessionFocus: number;
	chatTitle: string;
	chatMessages: WorkbenchChatMessage[];
	chatInput?: string;
	chatBusy?: boolean;
	changes: WorkbenchChange[];
	fileFocus: number;
	diff: WorkbenchDiff;
	/** Which column has keyboard focus (highlighted divider). */
	focus: WorkbenchFocus;
	message?: string;
	width: number;
	height: number;
}

const DIV = "#30323a";
const DIV_ACTIVE = "#a78bfa";

/** Pad/truncate a rendered line to exactly `w` visible cells. */
function fit(line: string, w: number): string {
	const vis = ansiVisibleWidth(line);
	if (vis === w) return line;
	if (vis < w) return line + " ".repeat(w - vis);
	// Truncate keeping escapes.
	const tokens = line.split(/(\x1b\[[0-9;]*m)/g);
	let out = "";
	let used = 0;
	for (const t of tokens) {
		if (t.startsWith("\x1b[")) {
			out += t;
			continue;
		}
		for (const ch of t) {
			if (used + 1 > w) break;
			out += ch;
			used += 1;
		}
	}
	return `${out}\x1b[0m`;
}

export function workbenchLines(state: WorkbenchViewState): string[] {
	const width = Math.max(80, state.width);
	const height = Math.max(16, state.height);
	// Three columns separated by two 3-char vertical rules (" │ ").
	const rulesW = 2 * 3;
	const colTotal = width - rulesW;
	// Sessions ~28%, files ~34%, chat gets the rest (widest, like the video).
	const sw = Math.max(18, Math.floor(colTotal * 0.28));
	const fw = Math.max(20, Math.floor(colTotal * 0.34));
	const cw = colTotal - sw - fw;

	const left = sessionsLines({ sessions: state.sessions, focus: state.sessionFocus, width: sw, height });
	const mid = chatLines({
		title: state.chatTitle,
		messages: state.chatMessages,
		inputPrompt: state.chatInput,
		busy: state.chatBusy,
		width: cw,
		height,
	});
	const right = filesLines({ changes: state.changes, diff: state.diff, focus: state.fileFocus, width: fw, height });

	const rows = Math.max(left.length, mid.length, right.length, height);
	const div = (active: boolean) => paint(" │ ", active ? DIV_ACTIVE : DIV);
	const out: string[] = [];
	for (let i = 0; i < rows; i++) {
		const l = fit(left[i] ?? "", sw);
		const m = fit(mid[i] ?? "", cw);
		const r = fit(right[i] ?? "", fw);
		out.push(
			l + div(state.focus === "sessions" || state.focus === "chat") + m + div(state.focus === "chat" || state.focus === "files") + r,
		);
	}
	return out;
}
