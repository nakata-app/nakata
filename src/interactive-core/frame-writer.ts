import { cursorPosition, ERASE_LINE, ERASE_SCREEN } from "../termio/csi.ts";
import {
	BSU,
	ESU,
	HIDE_CURSOR,
	SHOW_CURSOR,
} from "../termio/dec.ts";

export interface TerminalFrame {
	version: number;
	lines: readonly string[];
	cursor: { row: number; col: number; visible: boolean };
	/**
	 * Renderer-owned raw overlay (e.g. Kitty graphics protocol) written verbatim
	 * after the sanitized line diff. This is a separate channel from `lines`:
	 * `lines` is always sanitized (untrusted model/tool/file text), while
	 * `rawOverlay` is produced only by trusted renderer code and never contains
	 * user-controlled bytes. Written outside the synchronized-update block so
	 * native image escapes are not nested in DEC sync mode.
	 */
	rawOverlay?: string;
}

export interface OutputPort {
	write(chunk: string): boolean;
	on(event: "drain" | "error", listener: (...args: any[]) => void): unknown;
	off(event: "drain" | "error", listener: (...args: any[]) => void): unknown;
}

export interface FrameWriter {
	writeFrame(frame: TerminalFrame): void;
	dispose(): void;
}

/**
 * Final trust boundary before bytes reach the terminal. View lines may contain
 * model, tool, file or network text. Keep renderer-owned SGR colour sequences,
 * but remove OSC/CSI/DCS/cursor commands and C0/C1 controls so untrusted text
 * cannot set the clipboard/title, clear the screen or move the cursor.
 */
export function sanitizeTerminalLine(line: string): string {
	let out = "";
	for (let index = 0; index < line.length; index += 1) {
		const code = line.charCodeAt(index);
		if (code === 0x1b) {
			const kind = line[index + 1];
			if (kind === "[") {
				let end = index + 2;
				while (end < line.length) {
					const final = line.charCodeAt(end);
					if (final >= 0x40 && final <= 0x7e) break;
					end += 1;
				}
				if (end >= line.length) break;
				const sequence = line.slice(index, end + 1);
				if (/^\x1b\[[0-9;:]*m$/.test(sequence)) out += sequence;
				index = end;
				continue;
			}
			if (kind === "]") {
				let end = index + 2;
				while (end < line.length) {
					if (line.charCodeAt(end) === 0x07) break;
					if (line.charCodeAt(end) === 0x1b && line[end + 1] === "\\") {
						end += 1;
						break;
					}
					end += 1;
				}
				index = end;
				continue;
			}
			if (kind === "P" || kind === "X" || kind === "^" || kind === "_") {
				let end = index + 2;
				while (end < line.length) {
					if (line.charCodeAt(end) === 0x1b && line[end + 1] === "\\") {
						end += 1;
						break;
					}
					end += 1;
				}
				index = end;
				continue;
			}
			// Two-byte ESC families (save/restore cursor, charset selection, etc.).
			index += kind === undefined ? 0 : 1;
			continue;
		}
		if (code === 0x09) {
			out += "    ";
			continue;
		}
		if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) continue;
		out += line[index];
	}
	return out;
}

export function createFrameWriter(options: {
	output: OutputPort;
	synchronized: boolean;
	onClose: (code: string) => void;
	onError: (error: unknown) => void;
	// Called with the lines that were ACTUALLY committed to the terminal for a
	// frame. Mouse hit-testing must use this (the on-screen frame), never the
	// last COMPUTED frame: under backpressure a computed frame can be deferred to
	// pendingFrame while the screen still shows the previous one, so hit-testing
	// the computed frame would target rows the user cannot see ("click works then
	// stops after transcript growth").
	onFrameCommitted?: (lines: readonly string[]) => void;
}): FrameWriter {
	let previousLines: readonly string[] = [];
	let previousCursor: TerminalFrame["cursor"] | null = null;
	let writtenVersion = -1;
	let disposed = false;
	let backpressured = false;
	let drainAttached = false;
	let pendingFrame: TerminalFrame | null = null;
	let pendingRawOverlay: string | null = null;
	const terminalGoneCodes = new Set([
		"EPIPE",
		"EIO",
		"EBADF",
		"ENXIO",
		"ECONNRESET",
	]);

	function cloneFrame(frame: TerminalFrame): TerminalFrame {
		return {
			version: frame.version,
			lines: [...frame.lines],
			rawOverlay: frame.rawOverlay,
			cursor: { ...frame.cursor },
		};
	}

	function attachDrain() {
		if (drainAttached) return;
		drainAttached = true;
		options.output.on("drain", onDrain);
	}

	function onDrain() {
		options.output.off("drain", onDrain);
		drainAttached = false;
		backpressured = false;
		const overlay = pendingRawOverlay;
		pendingRawOverlay = null;
		if (overlay !== null) {
			backpressured = !options.output.write(overlay);
			if (backpressured) {
				attachDrain();
				return;
			}
		}
		const next = pendingFrame;
		pendingFrame = null;
		if (next) writeFrame(next);
	}

	function dispose() {
		if (disposed) return;
		disposed = true;
		pendingFrame = null;
		pendingRawOverlay = null;
		options.output.off("error", onOutputError);
		if (drainAttached) {
			options.output.off("drain", onDrain);
			drainAttached = false;
		}
	}

	function onOutputError(error: unknown) {
		const code = (error as { code?: unknown })?.code;
		if (typeof code === "string" && terminalGoneCodes.has(code)) {
			dispose();
			options.onClose(code);
			return;
		}
		options.onError(error);
	}

	function writeFrame(frame: TerminalFrame) {
		if (disposed || frame.version <= writtenVersion) return;
		if (backpressured) {
			if (!pendingFrame || frame.version > pendingFrame.version) {
				pendingFrame = cloneFrame(frame);
			}
			return;
		}

		const safeLines = frame.lines.map(sanitizeTerminalLine);
		const chunks: string[] = [];
		// Some terminals leave a border cell behind when a tall overlay collapses
		// inside a synchronized update. A display clear plus full repaint is rare
		// (only when a previously occupied row becomes empty) and removes that
		// terminal-dependent stale-cell path deterministically.
		const shrinkingLayout =
			previousLines.length > 0 &&
			previousLines.some(
				(previous, row) => previous.length > 0 && (safeLines[row] ?? "").length === 0,
			);
		if (shrinkingLayout) {
			chunks.push(ERASE_SCREEN);
			for (let row = 0; row < safeLines.length; row += 1) {
				const next = safeLines[row] ?? "";
				if (next.length === 0) continue;
				chunks.push(cursorPosition(row + 1, 1), next);
			}
		} else {
			const rowCount = Math.max(previousLines.length, safeLines.length);
			for (let row = 0; row < rowCount; row += 1) {
				const previous = previousLines[row] ?? "";
				const next = safeLines[row] ?? "";
				if (previous === next) continue;
				chunks.push(cursorPosition(row + 1, 1), ERASE_LINE, next);
			}
		}
		if (
			shrinkingLayout ||
			previousCursor?.row !== frame.cursor.row ||
			previousCursor?.col !== frame.cursor.col ||
			previousCursor?.visible !== frame.cursor.visible
		) {
			chunks.push(
				frame.cursor.visible ? SHOW_CURSOR : HIDE_CURSOR,
				cursorPosition(frame.cursor.row, frame.cursor.col),
			);
		}

		writtenVersion = frame.version;
		previousLines = safeLines;
		previousCursor = { ...frame.cursor };
		// This frame is now the on-screen truth: report its lines so hit-testing
		// targets what the user actually sees. Reported even when chunks is empty
		// (an identical frame) since the on-screen content is still these lines.
		options.onFrameCommitted?.(safeLines);
		const overlay = frame.rawOverlay ?? "";
		if (chunks.length === 0 && overlay === "") return;
		const body = chunks.join("");
		// Full-screen erase commands are not consistently honored when nested in
		// DEC synchronized-update mode (notably xterm.js/VHS can retain the old
		// top rows). A shrinking frame is already one atomic full repaint, so write
		// that rare path directly; ordinary incremental frames stay synchronized.
		if (chunks.length > 0) {
			backpressured = !options.output.write(
				options.synchronized && !shrinkingLayout ? `${BSU}${body}${ESU}` : body,
			);
		}
		// Renderer-owned raw overlay (Kitty graphics) is written verbatim, outside
		// the synchronized-update block so native image escapes are not nested in
		// DEC sync mode. It is a separate trusted channel, never sanitized text.
		if (overlay !== "") {
			if (backpressured) pendingRawOverlay = overlay;
			else backpressured = !options.output.write(overlay);
		}
		if (backpressured) attachDrain();
	}

	options.output.on("error", onOutputError);

	return {
		writeFrame,
		dispose,
	};
}
