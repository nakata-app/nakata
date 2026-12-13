// Pure ANSI view for the workbench CHAT pane — the middle column of the
// multi-session workbench. Renders a selected session's conversation as
// readable bubbles: user prompts, assistant replies, and folded tool lines.
// Same immediate-mode contract as the other views: bounded state -> lines.

import { paint, paintBold } from "../tui2/shared/paint.ts";
import { ansiVisibleWidth } from "../tui2/markdown.ts";
import type { WorkbenchChatMessage } from "./snapshot.ts";

export interface ChatViewState {
	title: string;
	messages: WorkbenchChatMessage[];
	/** Non-null while a message is being composed on the input line. */
	inputPrompt?: string;
	message?: string;
	/** True while an agent turn is running for this session. */
	busy?: boolean;
	width: number;
	height: number;
}

const C = {
	brand: "#a78bfa",
	rule: "#30323a",
	dim: "#777d8c",
	muted: "#9297a5",
	user: "#e0e0e0",
	assistant: "#c8b6ff",
	tool: "#67b8ff",
	toolErr: "#ff8d98",
	focus: "#f2f3f5",
} as const;

/** Word-wrap a plain string to `width` cells (no ANSI inside the input). */
function wrap(text: string, width: number): string[] {
	if (width <= 0) return [text];
	const out: string[] = [];
	for (const rawLine of text.split("\n")) {
		let line = rawLine;
		while (ansiVisibleWidth(line) > width) {
			// Prefer breaking at the last space within width.
			let cut = width;
			const slice = line.slice(0, width);
			const lastSpace = slice.lastIndexOf(" ");
			if (lastSpace > width * 0.5) cut = lastSpace;
			out.push(line.slice(0, cut));
			line = line.slice(cut).replace(/^ /, "");
		}
		out.push(line);
	}
	return out;
}

function truncatePlain(text: string, width: number): string {
	if (text.length <= width) return text;
	return width > 1 ? `${text.slice(0, width - 1)}…` : text.slice(0, Math.max(0, width));
}

export function chatLines(state: ChatViewState): string[] {
	const lines: string[] = [];
	const width = Math.max(40, state.width);
	const height = Math.max(10, state.height);
	const inner = width - 2;

	// Header: session title + busy indicator.
	const busyTag = state.busy ? paint("  • running…", C.tool) : "";
	lines.push(
		`${paintBold(" chat", C.brand)}  ${paintBold(truncatePlain(state.title || "(no session)", inner - 20), C.focus)}${busyTag}` +
			paint("   (i)nput (r)efresh (b)oard", C.dim),
	);
	lines.push(paint("─".repeat(inner), C.rule));

	// Body: render messages newest-fitting, so the latest turn is always visible.
	// Reserve 2 rows for the footer/input line.
	const bodyHeight = height - 4;
	const rendered: string[] = [];
	for (const m of state.messages) {
		const { label, color } =
			m.role === "user"
				? { label: "you", color: C.user }
				: m.role === "assistant"
					? { label: "svelka", color: C.assistant }
					: { label: "", color: m.text.startsWith("✗") ? C.toolErr : C.tool };
		if (m.role === "tool") {
			// Tool lines are compact, single-line, dim.
			rendered.push(paint(`   ${truncatePlain(m.text, inner - 3)}`, color));
			continue;
		}
		rendered.push(paintBold(` ${label}`, color));
		for (const w of wrap(m.text, inner - 1)) rendered.push(paint(` ${w}`, C.focus));
		rendered.push("");
	}
	// Keep only the tail that fits.
	const visible = rendered.length > bodyHeight ? rendered.slice(-bodyHeight) : rendered;
	if (visible.length === 0) lines.push(paint("  (no messages yet — press (i) to write)", C.muted));
	else for (const l of visible) lines.push(l);
	// Pad so the input line sits at the bottom.
	while (lines.length < height - 2) lines.push("");

	// Footer / input line.
	lines.push(paint("─".repeat(inner), C.rule));
	if (state.inputPrompt !== undefined) {
		lines.push(
			paintBold(" › ", C.brand) +
				paint(truncatePlain(state.inputPrompt, inner - 20), C.focus) +
				paint("█", C.brand) +
				paint("   (enter send · esc cancel)", C.dim),
		);
	} else if (state.message) {
		lines.push(`${paint(" ● ", C.brand)}${truncatePlain(state.message, inner - 6)}`);
	} else {
		lines.push(paint(" press (i) to write a message · (b) back to board", C.dim));
	}
	return lines;
}
