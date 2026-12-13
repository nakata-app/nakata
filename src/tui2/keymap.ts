import type { ParsedKey } from "../termio/parse-keypress.ts";

/**
 * Keymap for the core TUI: a parsed keypress becomes an action. Pure and
 * testable; the entry loop feeds raw input through parseMultipleKeypresses
 * and dispatches each ParsedKey here.
 */

export type CoreAction =
	| { type: "insert"; text: string }
	| { type: "submit" }
	| { type: "cursor-left" }
	| { type: "cursor-right" }
	| { type: "cursor-home" }
	| { type: "cursor-end" }
	| { type: "delete-before" }
	| { type: "delete-after" }
	| { type: "history-prev" }
	| { type: "history-next" }
	| { type: "interrupt" }
	| { type: "esc-press" }
	| { type: "ctrl-c" }
	| { type: "select-extend"; dir: "left" | "right" | "home" | "end" }
	| { type: "quit" }
	| { type: "clear" }
	| { type: "paste"; text: string }
	| { type: "overlay-key"; key: string }
	| { type: "vim-mode"; mode: "normal" | "insert" }
	| { type: "vim-motion"; key: string }
	| { type: "vim-operator"; key: string }
	| { type: "vim-undo" }
	| { type: "vim-redo" }
	| { type: "menu-complete" }
	| { type: "menu-prev" }
	| { type: "menu-next" }
	| { type: "menu-submit" }
	| { type: "fold-thinking" }
	| { type: "fold-tools" }
	| { type: "delete-word" }
	| { type: "kill-to-start" }
	| { type: "kill-to-end" }
	| { type: "yank" }
	| { type: "word-jump"; dir: "forward" | "back" }
	| { type: "cycle-permission" }
	| { type: "reverse-search" }
	| { type: "ptt-start" }
	| { type: "ptt-end" }
	| { type: "scroll"; dir: "up" | "down"; delta: number; paged?: boolean }
	| { type: "scroll-to-top" }
	| { type: "scroll-to-bottom" }
	| { type: "toggle-full-transcript" }
	| { type: "toggle-tool-overlay" }
	| { type: "background-live-tool" }
	| { type: "toggle-wire-dock" }
	| { type: "toggle-session-tabs" }
	| { type: "open-swarm-inspector" }
	| { type: "open-resume-picker" }
	| { type: "noop" };

export interface KeymapOptions {
	/** True while a turn is running (busy). */
	busy: boolean;
	/** True when an overlay (permission/question/picker) is open. */
	overlay: boolean;
	/** True when the input line is empty. */
	empty: boolean;
	/** Vim modal editing enabled (settings.tui.vim). */
	vim?: boolean;
	/** Current vim mode. */
	vimMode?: "normal" | "insert";
	/** True when the slash/mention autocomplete menu is open. */
	menu?: boolean;
	/** A bare /video wizard has finished picking options and awaits its prompt. */
	pendingVideoActive?: boolean;
}

/** True while a partial slash command has at least one visible completion. */
export function isSlashCommandMenuOpen(
	input: string,
	commandNames: readonly string[],
): boolean {
	const typed = /^\/(\S*)$/.exec(input)?.[1];
	if (typed === undefined) return false;
	const matches = commandNames.filter((name) => name.startsWith(typed));
	return (
		matches.length > 0 &&
		!(matches.length === 1 && matches[0] === typed)
	);
}

/** Map a parsed key to a core action. */
export function mapKey(key: ParsedKey, opts: KeymapOptions): CoreAction {
	if (key.isPasted) {
		return { type: "paste", text: key.sequence ?? "" };
	}
	// This is not a visual overlay: the composer must keep accepting the video
	// prompt. Only Esc gets the wizard-cancel meaning, including Vim normal mode.
	if (opts.pendingVideoActive && key.name === "escape") return { type: "interrupt" };
	if (opts.overlay) {
		// Overlay mode: Enter/Esc resolve, arrows navigate, printable keys are
		// forwarded to the overlay state machine (y/n/a for permission, 1-9/0
		// for question, type-to-search for the model picker, Tab for the help
		// panel's tab bar).
		if (key.ctrl && key.name === "s") {
			return { type: "overlay-key", key: "\x13" };
		}
		if (key.ctrl && key.name === "u") {
			return { type: "overlay-key", key: "\x15" };
		}
		if (key.ctrl && key.name === "e") {
			return { type: "overlay-key", key: "\x05" };
		}
		if (key.ctrl && key.name === "d") {
			return { type: "overlay-key", key: "\x04" };
		}
		if (key.ctrl && key.name === "space") {
			return { type: "noop" };
		}
		// Ctrl+P/Ctrl+N picker navigation (TUI1 parity): some SSH clients
		// (Termius) send arrows as SS3 which may not decode; these give a
		// decode-independent way to move the highlight. Idle Ctrl+P still folds
		// thinking; inside an overlay the picker owns the key.
		if (key.ctrl && key.name === "p") {
			return { type: "history-prev" };
		}
		if (key.ctrl && key.name === "n") {
			return { type: "history-next" };
		}
		if (key.name === "f8") {
			return { type: "noop" };
		}
		switch (key.name) {
			case "f2":
				return { type: "overlay-key", key: "\x1bOQ" };
			case "f4":
				return { type: "overlay-key", key: "\x1bOS" };
			case "return":
				return { type: "submit" };
			case "escape":
				return { type: "interrupt" };
			case "up":
			case "wheelup":
				return { type: "history-prev" };
			case "down":
			case "wheeldown":
				return { type: "history-next" };
			case "left":
				return { type: "overlay-key", key: "\x1b[D" };
			case "right":
				return { type: "overlay-key", key: "\x1b[C" };
			case "tab":
				return { type: "overlay-key", key: key.shift ? "\x1b[Z" : "\t" };
			case "backspace":
				return { type: "overlay-key", key: "\x7f" };
			case "delete":
				return { type: "overlay-key", key: "\x1b[3~" };
			case "wheelright":
				// Horizontal wheel: in an overlay it is the right arrow (effort
				// picker tracks it as →, help panel tabs, etc.); outside, consume
				// it so the raw SGR sequence never leaks into the composer.
				if (opts.overlay) return { type: "overlay-key", key: "\x1b[C" };
				return { type: "noop" };
			case "wheelleft":
				if (opts.overlay) return { type: "overlay-key", key: "\x1b[D" };
				return { type: "noop" };
			case "pageup":
				return { type: "overlay-key", key: "\x1b[5~" };
			case "pagedown":
				return { type: "overlay-key", key: "\x1b[6~" };
			case "home":
				return { type: "overlay-key", key: "\x1b[H" };
			case "end":
				return { type: "overlay-key", key: "\x1b[F" };
			default:
				break;
		}
		// PTYs are allowed to coalesce a printable run (for example "gpt") into
		// one read/token. Forward the whole run; dropping every token longer than
		// one byte made picker search lose characters under VHS/expect and fast
		// human typing.
		if (key.sequence && key.sequence.length > 0 && !key.fn) {
			return { type: "overlay-key", key: key.sequence };
		}
		return { type: "noop" };
	}
	if (key.name === "tab" && key.shift) {
		return { type: "cycle-permission" };
	}
	// Push-to-talk: Ctrl+Space starts recording, release (kitty CSI u) stops.
	// Overlay input never starts a recording.
	if (key.ctrl && key.name === "space") {
		if (key.eventType === "release") return { type: "ptt-end" };
		if (key.eventType === "repeat") return { type: "noop" };
		return { type: "ptt-start" };
	}
	if (key.name === "f8") {
		return { type: "noop" };
	}
	if (key.shift && (key.name === "left" || key.name === "right" || key.name === "home" || key.name === "end")) {
		return { type: "select-extend", dir: key.name };
	}
	if (opts.menu) {
		// Autocomplete menu open: Tab completes, Enter runs the highlighted
		// command, Up/Down navigate. Everything else falls through to normal
		// editing so the user can keep typing the query.
		switch (key.name) {
			case "tab":
				return { type: "menu-complete" };
			case "return":
			case "enter":
				return { type: "menu-submit" };
			case "up":
				return { type: "menu-prev" };
			case "down":
				return { type: "menu-next" };
			default:
				break;
		}
	}
	// A literal tab has no printable representation in the single-line
	// composer. Autocomplete consumes it above; otherwise keep it out of the
	// input instead of letting terminals display it as a run of spaces.
	if (key.name === "tab") {
		return { type: "noop" };
	}
	if (key.ctrl && key.name === "p") {
		return { type: "fold-thinking" };
	}
	if (key.ctrl && key.name === "o") {
		return { type: "fold-tools" };
	}
	if (opts.vim && opts.vimMode === "normal") {
		// Vim normal mode: printable keys are motions/operators, not text.
		switch (key.name) {
			case "return":
			case "enter":
				return { type: "submit" };
			case "escape":
				return opts.busy ? { type: "interrupt" } : { type: "noop" };
			case "left":
				return { type: "cursor-left" };
			case "right":
				return { type: "cursor-right" };
			case "home":
				return { type: "cursor-home" };
			case "end":
				return { type: "cursor-end" };
			case "backspace":
				return { type: "delete-before" };
			case "up":
				return { type: "history-prev" };
			case "down":
				return { type: "history-next" };
			default:
				break;
		}
		if (key.sequence && key.sequence.length === 1 && !key.fn) {
			const ch = key.sequence;
			if (ch === "i" || ch === "a" || ch === "I" || ch === "A") {
				return { type: "vim-mode", mode: "insert" };
			}
			if ("hjklwbeWBE0$^".includes(ch)) {
				return { type: "vim-motion", key: ch };
			}
			if (ch === "d" || ch === "c") {
				return { type: "vim-operator", key: ch };
			}
			if (ch === "u") {
				return { type: "vim-undo" };
			}
			if (ch === "x") {
				return { type: "delete-after" };
			}
			if (ch === "D") {
				return { type: "delete-after" };
			}
		}
		return { type: "noop" };
	}
	if (opts.vim && opts.vimMode === "insert") {
		// Vim insert mode: printable keys insert; escape returns to normal.
		switch (key.name) {
			case "escape":
				return { type: "vim-mode", mode: "normal" };
			case "return":
			case "enter":
				return { type: "submit" };
			case "left":
				return { type: "cursor-left" };
			case "right":
				return { type: "cursor-right" };
			case "home":
				return { type: "cursor-home" };
			case "end":
				return { type: "cursor-end" };
			case "backspace":
				return { type: "delete-before" };
			case "delete":
				return { type: "delete-after" };
			case "up":
				return { type: "history-prev" };
			case "down":
				return { type: "history-next" };
			default:
				break;
		}
		if (key.sequence && key.sequence.length > 0 && !key.fn) {
			return { type: "insert", text: key.sequence };
		}
		return { type: "noop" };
	}
	if (key.ctrl) {
		switch (key.name) {
			case "c":
				return { type: "ctrl-c" };
			case "t":
				return { type: "toggle-full-transcript" };
			case "_":
				return { type: "vim-redo" };
			case "d":
				return opts.empty ? { type: "quit" } : { type: "delete-after" };
			case "a":
				return { type: "cursor-home" };
			case "e":
				return { type: "cursor-end" };
			case "u":
				return { type: "kill-to-start" };
			case "k":
				return { type: "kill-to-end" };
			case "l":
				return { type: "clear" };
			case "p":
				return { type: "fold-thinking" };
			case "o":
				return { type: "fold-tools" };
			case "w":
				return { type: "delete-word" };
			case "y":
				return { type: "yank" };
			case "r":
				return { type: "reverse-search" };
			case "b":
				// Show/hide the live tool-execution overlay (Ctrl+B). The overlay
				// auto-appears while tools run; this pins/dismisses it manually.
				return { type: "toggle-tool-overlay" };
			case "g":
				// Detach the live Bash command to the background (Ctrl+G), so the
				// turn stops waiting on it; no-op when nothing is running.
				return { type: "background-live-tool" };
			default:
				return { type: "noop" };
		}
	}
	if (key.meta && (key.name === "f" || key.name === "F")) {
		return { type: "word-jump", dir: "forward" };
	}
	if (key.meta && (key.name === "b" || key.name === "B")) {
		return { type: "word-jump", dir: "back" };
	}
	if (
		key.meta &&
		(key.name === "p" || key.name === "P" || key.sequence === "\x1bp" || key.sequence === "\x1bP")
	) {
		return { type: "toggle-wire-dock" };
	}
	if (
		key.meta &&
		(key.name === "t" || key.name === "T" || key.sequence === "\x1bt" || key.sequence === "\x1bT")
	) {
		return { type: "toggle-session-tabs" };
	}
	if (
		key.meta &&
		(key.name === "a" || key.name === "A" || key.sequence === "\x1ba" || key.sequence === "\x1bA")
	) {
		return { type: "open-swarm-inspector" };
	}
	if (
		key.meta &&
		(key.name === "r" || key.name === "R" || key.sequence === "\x1br" || key.sequence === "\x1bR")
	) {
		return { type: "open-resume-picker" };
	}
	switch (key.name) {
		case "return":
		case "enter":
			return { type: "submit" };
		case "escape":
			return { type: "esc-press" };
		case "left":
			return { type: "cursor-left" };
		case "right":
			return { type: "cursor-right" };
		case "home":
			return opts.empty ? { type: "scroll-to-top" } : { type: "cursor-home" };
		case "end":
			// Empty input: the transcript banner promises "press End … to return"
			// — End snaps back to the live bottom (follow mode). With text, the
			// composer cursor jump wins.
			return opts.empty ? { type: "scroll-to-bottom" } : { type: "cursor-end" };
		case "backspace":
			return { type: "delete-before" };
		case "delete":
			return { type: "delete-after" };
		case "up":
			// Empty input: walk the transcript instead of the command history
			// (Termius sends wheel as arrow keys via DECSET 1007; scrolling the
			// history on an empty line is useless, the user wants to read the
			// messages above). One line per step for smooth scrolling.
			return opts.empty
				? { type: "scroll", dir: "up", delta: 1 }
				: { type: "history-prev" };
		case "down":
			return opts.empty
				? { type: "scroll", dir: "down", delta: 1 }
				: { type: "history-next" };
		case "pageup":
			// A full page: entry.ts resolves the concrete step from the live
			// viewport height (pageStep) so navigation is predictable on any size.
			return { type: "scroll", dir: "up", delta: 10, paged: true };
		case "pagedown":
			return { type: "scroll", dir: "down", delta: 10, paged: true };
		case "wheelup":
			// One line per wheel tick (smooth, native-terminal feel).
			return { type: "scroll", dir: "up", delta: 1 };
		case "wheeldown":
			return { type: "scroll", dir: "down", delta: 1 };
		case "wheelright":
		case "wheelleft":
			// Horizontal scroll: no transcript meaning (rows wrap); consume it so
			// the raw `ESC[<66;col;rowM` bytes can never leak into the composer
			// via the printable fallback below.
			return { type: "noop" };
		default:
			break;
	}
	// CSI-u retains the raw escape sequence; a plain Space is still text.
	if (key.name === "space" && !key.ctrl && !key.meta && !key.option && !key.super) {
		return key.eventType === "release" ? { type: "noop" } : { type: "insert", text: " " };
	}
	// Printable character: insert it.
	if (
		key.sequence &&
		key.sequence.length > 0 &&
		!key.fn &&
		// Guard against control/escape bytes riding a nav-key name we don't
		// recognize (e.g. an unhandled SGR mouse variant): those are terminal
		// traffic, never composer text.
		!/[\x00-\x1b\x7f]/.test(key.sequence)
	) {
		return { type: "insert", text: key.sequence };
	}
	return { type: "noop" };
}
