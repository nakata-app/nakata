/**
 * Headless ANSI → screen emulator for visual verification.
 *
 * Consumes the escape sequences the TUI2 frame-writer emits (diff-based
 * repaints: `CSI row;col H` + `CSI 2 K` + content, wrapped in BSU/ESU
 * synchronized-update markers, inside the alt-screen) and produces a
 * plain-text screen snapshot that can be diffed in tests/CI — no browser,
 * no xterm.js, no PTY needed.
 *
 * This is the PHASE-0b core: it lets us replay a recorded cast.json (or feed
 * live frame-writer output) and assert on the *visible* screen state, which
 * is exactly what PHASE-5's e2e visual verification needs to compare TUI1
 * vs TUI2 without a real terminal.
 *
 * Scope: a faithful-enough VT100 subset for what svelka emits. SGR colors,
 * OSC-8 hyperlinks, OSC titles, mouse/DEC modes are parsed and *ignored*
 * (the snapshot is plain text). Cursor movement, erase, alt-screen, and
 * line wrap are honored so rows land where the frame-writer put them.
 */

export interface ScreenSnapshot {
	/** Visible text per row, ANSI stripped, trailing spaces trimmed. */
	rows: string[];
	/** 0-indexed cursor position + visibility. */
	cursor: { row: number; col: number; visible: boolean };
	width: number;
	height: number;
}

const ESC = "\x1b";
const BEL = "\x07";

/** Is a byte a CSI parameter byte (0x30–0x3f)? */
function isCsiParam(ch: string): boolean {
	const c = ch.charCodeAt(0);
	return c >= 0x30 && c <= 0x3f;
}

/** Is a byte a CSI intermediate byte (0x20–0x2f)? */
function isCsiIntermediate(ch: string): boolean {
	const c = ch.charCodeAt(0);
	return c >= 0x20 && c <= 0x2f;
}

export class AnsiScreen {
	private cells: string[][];
	private cursorRow = 0;
	private cursorCol = 0;
	private cursorVisible = true;
	private savedCursor: { row: number; col: number } | null = null;
	private width: number;
	private height: number;

	constructor(width: number, height: number) {
		this.width = Math.max(1, Math.floor(width));
		this.height = Math.max(1, Math.floor(height));
		this.cells = Array.from({ length: this.height }, () =>
			Array<string>(this.width).fill(" "),
		);
	}

	/** Feed a raw ANSI chunk (as the frame-writer / PTY would emit it). */
	write(chunk: string): void {
		let i = 0;
		while (i < chunk.length) {
			const ch = chunk[i];
			if (ch === ESC) {
				const next = chunk[i + 1];
				if (next === "[") {
					i = this.consumeCsi(chunk, i + 2);
				} else if (next === "]") {
					i = this.consumeOsc(chunk, i + 2);
				} else if (next === "(" || next === ")") {
					i += 3; // charset designation: ignore
				} else {
					i += 2; // lone ESC + unknown: ignore
				}
				continue;
			}
			if (ch === "\n") {
				// PTY output has ONLCR on by default, so a LF behaves as CRLF:
				// advance the row AND return the column to 0.
				this.cursorCol = 0;
				this.cursorRow += 1;
				this.scrollIfNeeded();
				i += 1;
				continue;
			}
			if (ch === "\r") {
				this.cursorCol = 0;
				i += 1;
				continue;
			}
			if (ch === "\b") {
				this.cursorCol = Math.max(0, this.cursorCol - 1);
				i += 1;
				continue;
			}
			if (ch === "\t") {
				this.cursorCol = Math.min(this.width - 1, this.cursorCol + (8 - (this.cursorCol % 8)));
				i += 1;
				continue;
			}
			if (ch === BEL || ch.charCodeAt(0) < 0x20) {
				i += 1; // other C0 controls: ignore
				continue;
			}
			// Printable: write at cursor, advance with wrap.
			this.putChar(ch);
			this.cursorCol += 1;
			if (this.cursorCol >= this.width) {
				this.cursorCol = 0;
				this.cursorRow += 1;
				this.scrollIfNeeded();
			}
			i += 1;
		}
	}

	/** Current plain-text snapshot. */
	snapshot(): ScreenSnapshot {
		return {
			rows: this.cells.map((row) => row.join("").replace(/\s+$/, "")),
			cursor: {
				row: this.cursorRow,
				col: this.cursorCol,
				visible: this.cursorVisible,
			},
			width: this.width,
			height: this.height,
		};
	}

	private putChar(ch: string): void {
		if (this.cursorRow < 0 || this.cursorRow >= this.height) return;
		if (this.cursorCol < 0 || this.cursorCol >= this.width) return;
		this.cells[this.cursorRow][this.cursorCol] = ch;
	}

	private scrollIfNeeded(): void {
		if (this.cursorRow < this.height) return;
		// Scroll up one line: drop the top row, blank the bottom, cursor to last row.
		this.cells.shift();
		this.cells.push(Array<string>(this.width).fill(" "));
		this.cursorRow = this.height - 1;
	}

	/** Parse a CSI sequence starting at `start` (index of the byte after `ESC [`). */
	private consumeCsi(chunk: string, start: number): number {
		let i = start;
		let params = "";
		let privateMarker = "";
		while (i < chunk.length && isCsiParam(chunk[i])) {
			if (chunk[i] === "?") privateMarker = "?";
			else params += chunk[i];
			i += 1;
		}
		while (i < chunk.length && isCsiIntermediate(chunk[i])) i += 1;
		if (i >= chunk.length) return i; // truncated: drop the rest
		const final = chunk[i];
		i += 1;

		const nums = params
			.split(";")
			.map((p) => (p === "" ? 0 : Number(p)))
			.filter((n) => !Number.isNaN(n));
		const n = (idx: number, fallback: number): number =>
			nums[idx] === undefined ? fallback : nums[idx];

		switch (final) {
			case "H":
			case "f": {
				// CUP / HVP: row;col (1-indexed, default 1;1)
				const row = Math.max(1, n(0, 1));
				const col = Math.max(1, n(1, 1));
				this.cursorRow = Math.min(this.height - 1, row - 1);
				this.cursorCol = Math.min(this.width - 1, col - 1);
				break;
			}
			case "A": // CUU
				this.cursorRow = Math.max(0, this.cursorRow - Math.max(1, n(0, 1)));
				break;
			case "B": // CUD
				this.cursorRow = Math.min(this.height - 1, this.cursorRow + Math.max(1, n(0, 1)));
				break;
			case "C": // CUF
				this.cursorCol = Math.min(this.width - 1, this.cursorCol + Math.max(1, n(0, 1)));
				break;
			case "D": // CUB
				this.cursorCol = Math.max(0, this.cursorCol - Math.max(1, n(0, 1)));
				break;
			case "G": // CHA: column absolute
				this.cursorCol = Math.min(this.width - 1, Math.max(0, n(0, 1) - 1));
				break;
			case "J": {
				// ED: 0 = clear to end, 1 = clear to start, 2 = clear ALL (cursor-independent)
				const mode = n(0, 0);
				if (mode === 2) {
					this.clearAll();
				} else if (mode === 0) {
					this.clearFrom(this.cursorRow, this.cursorCol);
				} else if (mode === 1) {
					this.clearTo(this.cursorRow, this.cursorCol);
				}
				break;
			}
			case "K": {
				// EL: 0 = to end, 1 = to start, 2 = all
				const mode = n(0, 0);
				if (mode === 0) {
					this.clearRowFrom(this.cursorRow, this.cursorCol);
				} else if (mode === 1) {
					this.clearRowTo(this.cursorRow, this.cursorCol);
				} else {
					this.clearRow(this.cursorRow);
				}
				break;
			}
			case "X": {
				// ECH: erase n chars from cursor
				const count = Math.max(1, n(0, 1));
				for (let c = 0; c < count; c++) {
					const col = this.cursorCol + c;
					if (col >= this.width) break;
					this.cells[this.cursorRow][col] = " ";
				}
				break;
			}
			case "m": // SGR: colors/bold — ignored for plain-text snapshot
				break;
			case "s": // SCOSC: save cursor
				this.savedCursor = { row: this.cursorRow, col: this.cursorCol };
				break;
			case "u": // SCORC: restore cursor
				if (this.savedCursor) {
					this.cursorRow = this.savedCursor.row;
					this.cursorCol = this.savedCursor.col;
				}
				break;
			case "h":
			case "l": {
				// SM/RM. Private modes: 1049 alt-screen, 25 cursor visible.
				if (privateMarker === "?") {
					for (const m of nums) {
						if (m === 1049) {
							if (final === "h") {
								this.clearAll();
								this.savedCursor = { row: this.cursorRow, col: this.cursorCol };
								this.cursorRow = 0;
								this.cursorCol = 0;
							}
							// exit alt-screen: cursor already restored by the writer's exitSeq
						} else if (m === 25) {
							this.cursorVisible = final === "h";
						}
						// 1000/1002/1003/1006 (mouse), 2026 (sync), 2004 (paste),
						// 1004 (focus), 1007 (alt scroll): ignored for snapshot.
					}
				}
				break;
			}
			case "r": // DECSTBM: scroll region — ignored (full-screen writer)
			case "q": // DECSCUSR: cursor style — ignored
			case "n": // DSR: device status — ignored
			default:
				break;
		}
		return i;
	}

	/** Parse an OSC sequence starting at `start` (index after `ESC ]`). */
	private consumeOsc(chunk: string, start: number): number {
		let i = start;
		while (i < chunk.length) {
			const ch = chunk[i];
			if (ch === BEL) return i + 1; // BEL-terminated
			if (ch === ESC && chunk[i + 1] === "\\") return i + 2; // ST-terminated
			i += 1;
		}
		return i; // truncated: drop the rest
	}

	private clearRow(row: number): void {
		if (row < 0 || row >= this.height) return;
		for (let c = 0; c < this.width; c++) this.cells[row][c] = " ";
	}

	private clearRowFrom(row: number, col: number): void {
		if (row < 0 || row >= this.height) return;
		for (let c = col; c < this.width; c++) this.cells[row][c] = " ";
	}

	private clearRowTo(row: number, col: number): void {
		if (row < 0 || row >= this.height) return;
		for (let c = 0; c <= col; c++) this.cells[row][c] = " ";
	}

	private clearFrom(row: number, col: number): void {
		this.clearRowFrom(row, col);
		for (let r = row + 1; r < this.height; r++) this.clearRow(r);
	}

	private clearTo(row: number, col: number): void {
		this.clearRowTo(row, col);
		for (let r = 0; r < row; r++) this.clearRow(r);
	}

	private clearAll(): void {
		for (let r = 0; r < this.height; r++) this.clearRow(r);
	}
}

/**
 * Replay a recorded cast.json ([[t_seconds, base64_chunk], ...]) through an
 * AnsiScreen and return the final snapshot. This is the bridge between the
 * existing `rec_pty.py` recorder and headless visual verification.
 */
export function replayCast(
	cast: Array<[number, string]>,
	width: number,
	height: number,
): ScreenSnapshot {
	const screen = new AnsiScreen(width, height);
	for (const [, b64] of cast) {
		const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
		screen.write(new TextDecoder().decode(bytes));
	}
	return screen.snapshot();
}
