import { describe, expect, test } from "bun:test";
import {
	isSlashCommandMenuOpen,
	type KeymapOptions,
	mapKey,
} from "./keymap.ts";

function key(partial: Partial<Parameters<typeof mapKey>[0]> = {}): Parameters<typeof mapKey>[0] {
	return {
		kind: "key",
		fn: false,
		name: undefined,
		ctrl: false,
		meta: false,
		shift: false,
		option: false,
		super: false,
		sequence: undefined,
		raw: undefined,
		isPasted: false,
		...partial,
	} as Parameters<typeof mapKey>[0];
}

const idle: KeymapOptions = { busy: false, overlay: false, empty: false };
const busy: KeymapOptions = { busy: true, overlay: false, empty: false };
const overlay: KeymapOptions = { busy: false, overlay: true, empty: false };

describe("mapKey", () => {
	test("End on empty input snaps the transcript back to the bottom; with text it moves the cursor", () => {
		// The "▼ you're viewing older history · press End … to return" banner
		// promises a one-key return to follow mode.
		expect(mapKey(key({ name: "end" }), { ...idle, empty: true })).toEqual({
			type: "scroll-to-bottom",
		});
		expect(mapKey(key({ name: "end" }), idle)).toEqual({
			type: "cursor-end",
		});
	});

	test("Home on empty input scrolls to top of transcript; with text it moves cursor to start", () => {
		expect(mapKey(key({ name: "home" }), { ...idle, empty: true })).toEqual({
			type: "scroll-to-top",
		});
		expect(mapKey(key({ name: "home" }), idle)).toEqual({
			type: "cursor-home",
		});
	});

	test("printable characters insert", () => {
		expect(mapKey(key({ name: "a", sequence: "a" }), idle)).toEqual({
			type: "insert",
			text: "a",
		});
		expect(mapKey(key({ name: "space", sequence: " " }), idle)).toEqual({
			type: "insert",
			text: " ",
		});
	});

	test("enter submits, backspace deletes before", () => {
		expect(mapKey(key({ name: "return" }), idle)).toEqual({ type: "submit" });
		// \n (piped/PTY Enter) maps to name "enter" in parse-keypress; it must
		// submit too, otherwise expect-style drivers can never send a prompt.
		expect(mapKey(key({ name: "enter" }), idle)).toEqual({ type: "submit" });
		expect(mapKey(key({ name: "backspace" }), idle)).toEqual({
			type: "delete-before",
		});
	});

	test("arrows move cursor and history", () => {
		expect(mapKey(key({ name: "left" }), idle)).toEqual({ type: "cursor-left" });
		expect(mapKey(key({ name: "right" }), idle)).toEqual({ type: "cursor-right" });
		expect(mapKey(key({ name: "up" }), idle)).toEqual({ type: "history-prev" });
		expect(mapKey(key({ name: "down" }), idle)).toEqual({ type: "history-next" });
	});

	test("empty input: up/down scroll the transcript (Termius wheel parity)", () => {
		const empty: KeymapOptions = { busy: false, overlay: false, empty: true };
		expect(mapKey(key({ name: "up" }), empty)).toEqual({
			type: "scroll",
			dir: "up",
			delta: 1,
		});
		expect(mapKey(key({ name: "down" }), empty)).toEqual({
			type: "scroll",
			dir: "down",
			delta: 1,
		});
		// Non-empty input keeps the history walk.
		expect(mapKey(key({ name: "up" }), idle)).toEqual({ type: "history-prev" });
	});

	test("ctrl-c reports ctrl-c (draft-clear/exit-guard lives in entry)", () => {
		expect(mapKey(key({ name: "c", ctrl: true }), idle)).toEqual({
			type: "ctrl-c",
		});
		expect(mapKey(key({ name: "c", ctrl: true }), busy)).toEqual({
			type: "ctrl-c",
		});
	});

	test("ctrl-d quits on empty input, deletes after otherwise", () => {
		expect(
			mapKey(key({ name: "d", ctrl: true }), { ...idle, empty: true }),
		).toEqual({ type: "quit" });
		expect(mapKey(key({ name: "d", ctrl: true }), idle)).toEqual({
			type: "delete-after",
		});
	});

	test("ctrl-a/e home/end, ctrl-u/k kill line halves", () => {
		expect(mapKey(key({ name: "a", ctrl: true }), idle)).toEqual({
			type: "cursor-home",
		});
		expect(mapKey(key({ name: "e", ctrl: true }), idle)).toEqual({
			type: "cursor-end",
		});
		expect(mapKey(key({ name: "u", ctrl: true }), idle)).toEqual({
			type: "kill-to-start",
		});
		expect(mapKey(key({ name: "k", ctrl: true }), idle)).toEqual({
			type: "kill-to-end",
		});
	});

	test("ctrl-p folds thinking, ctrl-o folds tools", () => {
		expect(mapKey(key({ name: "p", ctrl: true }), idle)).toEqual({
			type: "fold-thinking",
		});
		expect(mapKey(key({ name: "o", ctrl: true }), idle)).toEqual({
			type: "fold-tools",
		});
	});

	test("alt-p toggles the peer dock without stealing ctrl-p", () => {
		expect(mapKey(key({ meta: true, sequence: "\x1bp" }), idle)).toEqual({
			type: "toggle-wire-dock",
		});
		expect(mapKey(key({ meta: true, sequence: "\x1bP" }), idle)).toEqual({
			type: "toggle-wire-dock",
		});
		expect(mapKey(key({ name: "p", ctrl: true }), idle)).toEqual({
			type: "fold-thinking",
		});
	});

	test("alt-a opens the live/history agent session inspector", () => {
		expect(mapKey(key({ meta: true, sequence: "\x1ba" }), idle)).toEqual({
			type: "open-swarm-inspector",
		});
		expect(mapKey(key({ meta: true, sequence: "\x1bA" }), busy)).toEqual({
			type: "open-swarm-inspector",
		});
		expect(mapKey(key({ name: "a", ctrl: true }), idle)).toEqual({
			type: "cursor-home",
		});
	});

	test("ctrl-t toggles the full transcript", () => {
		expect(mapKey(key({ name: "t", ctrl: true }), idle)).toEqual({
			type: "toggle-full-transcript",
		});
	});

	test("ctrl-w deletes the word before the cursor, ctrl-y yanks", () => {
		expect(mapKey(key({ name: "w", ctrl: true }), idle)).toEqual({
			type: "delete-word",
		});
		expect(mapKey(key({ name: "y", ctrl: true }), idle)).toEqual({
			type: "yank",
		});
		expect(mapKey(key({ name: "u", ctrl: true }), idle)).toEqual({
			type: "kill-to-start",
		});
		expect(mapKey(key({ name: "k", ctrl: true }), idle)).toEqual({
			type: "kill-to-end",
		});
		// vim normal mode w is a motion (word forward), not the delete
		const vimIdle = { ...idle, vim: true, vimMode: "normal" as const };
		expect(mapKey(key({ name: "w", sequence: "w" }), vimIdle)).toEqual({
			type: "vim-motion",
			key: "w",
		});
		// insert mode must NOT hijack w typing
		const vimInsert = { ...idle, vim: true, vimMode: "insert" as const };
		expect(mapKey(key({ name: "w", sequence: "w" }), vimInsert)).toEqual({
			type: "insert",
			text: "w",
		});
	});

	test("alt-f / alt-b jump words", () => {
		expect(mapKey(key({ name: "f", meta: true }), idle)).toEqual({
			type: "word-jump",
			dir: "forward",
		});
		expect(mapKey(key({ name: "b", meta: true }), idle)).toEqual({
			type: "word-jump",
			dir: "back",
		});
	});

	test("ctrl-r opens the reverse search overlay", () => {
		expect(mapKey(key({ name: "r", ctrl: true }), idle)).toEqual({
			type: "reverse-search",
		});
		// vim normal mode: ctrl keys are not motions, so ctrl-r is a no-op
		const vimIdle = { ...idle, vim: true, vimMode: "normal" as const };
		expect(mapKey(key({ name: "r", ctrl: true }), vimIdle)).toEqual({
			type: "noop",
		});
	});

	test("Shift+Tab cycles the permission mode outside overlays", () => {
		expect(mapKey(key({ name: "tab", shift: true }), idle)).toEqual({
			type: "cycle-permission",
		});
	});

	test("shift+arrows extend the input selection", () => {
		expect(mapKey(key({ name: "left", shift: true }), idle)).toEqual({
			type: "select-extend",
			dir: "left",
		});
		expect(mapKey(key({ name: "right", shift: true }), idle)).toEqual({
			type: "select-extend",
			dir: "right",
		});
		expect(mapKey(key({ name: "home", shift: true }), idle)).toEqual({
			type: "select-extend",
			dir: "home",
		});
		expect(mapKey(key({ name: "end", shift: true }), idle)).toEqual({
			type: "select-extend",
			dir: "end",
		});
		// plain arrows still move the cursor
		expect(mapKey(key({ name: "left" }), idle)).toEqual({ type: "cursor-left" });
	});

	test("escape outside overlays reports esc-press (counter lives in entry)", () => {
		expect(mapKey(key({ name: "escape" }), idle)).toEqual({ type: "esc-press" });
		expect(mapKey(key({ name: "escape" }), busy)).toEqual({ type: "esc-press" });
	});

	test("overlay distinguishes Shift+Tab (backward) from Tab", () => {
		expect(mapKey(key({ name: "tab" }), overlay)).toEqual({
			type: "overlay-key",
			key: "\t",
		});
		expect(mapKey(key({ name: "tab", shift: true }), overlay)).toEqual({
			type: "overlay-key",
			key: "\x1b[Z",
		});
	});

	test("overlay forwards editing and paging keys", () => {
		expect(mapKey(key({ name: "backspace" }), overlay)).toEqual({
			type: "overlay-key",
			key: "\x7f",
		});
		expect(mapKey(key({ name: "pagedown" }), overlay)).toEqual({
			type: "overlay-key",
			key: "\x1b[6~",
		});
		expect(mapKey(key({ name: "s", ctrl: true }), overlay)).toEqual({
			type: "overlay-key",
			key: "\x13",
		});
	});

	test("overlay mode forwards enter/esc/arrows and printable keys", () => {
		expect(mapKey(key({ name: "return" }), overlay)).toEqual({ type: "submit" });
		expect(mapKey(key({ name: "escape" }), overlay)).toEqual({
			type: "interrupt",
		});
		expect(mapKey(key({ name: "up" }), overlay)).toEqual({
			type: "history-prev",
		});
		expect(mapKey(key({ name: "a", sequence: "a" }), overlay)).toEqual({
			type: "overlay-key",
			key: "a",
		});
		expect(mapKey(key({ name: undefined, sequence: "gpt" }), overlay)).toEqual({
			type: "overlay-key",
			key: "gpt",
		});
		expect(mapKey(key({ name: "f1", fn: true }), overlay)).toEqual({
			type: "noop",
		});
	});

	test("pending video cancels on one Escape without turning the composer into an overlay", () => {
		const pendingVideo: KeymapOptions = {
			busy: false,
			overlay: false,
			empty: false,
			vim: true,
			vimMode: "normal",
			pendingVideoActive: true,
		};
		expect(mapKey(key({ name: "escape" }), pendingVideo)).toEqual({ type: "interrupt" });
		expect(mapKey(key({ name: "a", sequence: "a" }), pendingVideo)).toEqual({ type: "vim-mode", mode: "insert" });
		expect(mapKey(key({ name: "escape" }), { ...pendingVideo, pendingVideoActive: false })).toEqual({ type: "noop" });
	});

	test("paste inserts the pasted text", () => {
		expect(
			mapKey(key({ isPasted: true, sequence: "pasted" }), idle),
		).toEqual({ type: "paste", text: "pasted" });
	});

	test("function keys and unknown sequences are noop", () => {
		expect(mapKey(key({ name: "f1", fn: true }), idle)).toEqual({ type: "noop" });
		expect(mapKey(key({ name: undefined, sequence: undefined }), idle)).toEqual({
			type: "noop",
		});
	});

	test("menu open: tab completes, enter submits, arrows navigate", () => {
		const menu: KeymapOptions = { ...idle, menu: true };
		expect(mapKey(key({ name: "tab" }), menu)).toEqual({ type: "menu-complete" });
		expect(mapKey(key({ name: "return" }), menu)).toEqual({ type: "menu-submit" });
		expect(mapKey(key({ name: "up" }), menu)).toEqual({ type: "menu-prev" });
		expect(mapKey(key({ name: "down" }), menu)).toEqual({ type: "menu-next" });
		expect(mapKey(key({ name: "a", sequence: "a" }), menu)).toEqual({
			type: "insert",
			text: "a",
		});
	});

	test("plain Tab never inserts a raw tab into the composer", () => {
		expect(mapKey(key({ name: "tab", sequence: "\t" }), idle)).toEqual({
			type: "noop",
		});
	});

	test("ctrl+space starts push-to-talk, release stops it", () => {
		expect(mapKey(key({ name: "space", ctrl: true }), idle)).toEqual({
			type: "ptt-start",
		});
		expect(
			mapKey(key({ name: "space", ctrl: true, eventType: "release" }), idle),
		).toEqual({ type: "ptt-end" });
		expect(
			mapKey(key({ name: "space", ctrl: true, eventType: "repeat" }), idle),
		).toEqual({ type: "noop" });
	});

	test("CSI-u plain Space inserts whitespace, never an escape sequence", () => {
		expect(mapKey(key({ name: "space", sequence: "\x1b[32;1:1u", eventType: "press" }), idle)).toEqual({ type: "insert", text: " " });
		expect(mapKey(key({ name: "space", sequence: "\x1b[32;1:3u", eventType: "release" }), idle)).toEqual({ type: "noop" });
	});

	test("f8 never starts voice capture", () => {
		expect(mapKey(key({ name: "f8" }), idle)).toEqual({ type: "noop" });
		expect(mapKey(key({ name: "f8", eventType: "repeat" }), idle)).toEqual({ type: "noop" });
		expect(mapKey(key({ name: "f8", eventType: "release" }), idle)).toEqual({
			type: "noop",
		});
	});

	test("pageup/pagedown and wheel scroll the transcript", () => {
		// PageUp/PageDown are flagged `paged`; entry.ts resolves the concrete step
		// from the live viewport height (a full page minus one row of overlap).
		expect(mapKey(key({ name: "pageup" }), idle)).toEqual({
			type: "scroll",
			dir: "up",
			delta: 10,
			paged: true,
		});
		expect(mapKey(key({ name: "pagedown" }), idle)).toEqual({
			type: "scroll",
			dir: "down",
			delta: 10,
			paged: true,
		});
		expect(mapKey(key({ name: "wheelup" }), idle)).toEqual({
			type: "scroll",
			dir: "up",
			delta: 1,
		});
		expect(mapKey(key({ name: "wheeldown" }), idle)).toEqual({
			type: "scroll",
			dir: "down",
			delta: 1,
		});
	});

	test("horizontal wheel is consumed, never leaks into the composer", () => {
		// Trackpad sideways scroll arrives as SGR buttons 66/67. Before the fix
		// the printable fallback inserted the raw `ESC[<66;col;rowM` bytes as
		// composer text ("TUI buga girdi").
		const seq = "\x1b[<66;21;48M";
		expect(mapKey(key({ name: "wheelright", sequence: seq }), idle)).toEqual({
			type: "noop",
		});
		// In an overlay the horizontal wheel is directional: it maps to the
		// left/right arrows (effort picker tracks it as ←/→, help panel tabs).
		expect(mapKey(key({ name: "wheelright", sequence: seq }), overlay)).toEqual({
			type: "overlay-key",
			key: "\x1b[C",
		});
		expect(mapKey(key({ name: "wheelleft", sequence: seq }), overlay)).toEqual({
			type: "overlay-key",
			key: "\x1b[D",
		});
		expect(mapKey(key({ name: "wheelleft", sequence: seq }), busy)).toEqual({
			type: "noop",
		});
		expect(mapKey(key({ name: "wheelright", sequence: seq }), busy)).toEqual({
			type: "noop",
		});
	});

	test("control/escape bytes never insert even under an unknown nav-key name", () => {
		const rawMouse = "\x1b[<99;21;48M";
		expect(mapKey(key({ name: "mouse", sequence: rawMouse }), idle)).toEqual({
			type: "noop",
		});
	});

	test("push-to-talk keys are noop while an overlay owns the input", () => {
		expect(mapKey(key({ name: "space", ctrl: true }), overlay)).toEqual({
			type: "noop",
		});
		expect(mapKey(key({ name: "f8" }), overlay)).toEqual({ type: "noop" });
	});

	test("partial slash commands report an open completion menu in the same input chunk", () => {
		expect(isSlashCommandMenuOpen("/eff", ["effort", "help"])).toBe(true);
		expect(isSlashCommandMenuOpen("/effort", ["effort", "help"])).toBe(false);
		expect(isSlashCommandMenuOpen("/effort ", ["effort", "help"])).toBe(false);
	});
});

describe("mapKey tool overlay toggle", () => {
	test("ctrl-b toggles the live tool overlay", () => {
		expect(mapKey(key({ name: "b", ctrl: true }), idle)).toEqual({
			type: "toggle-tool-overlay",
		});
		expect(mapKey(key({ name: "b", ctrl: true }), busy)).toEqual({
			type: "toggle-tool-overlay",
		});
	});

	test("ctrl-b is inert inside overlays (overlay owns the key)", () => {
		const action = mapKey(key({ name: "b", ctrl: true }), overlay);
		// The overlay state machine owns ctrl+b; it must never reach the
		// transcript toggle while an overlay is open.
		expect(action.type).not.toBe("toggle-tool-overlay");
		expect(
			mapKey(key({ name: "b", ctrl: true, sequence: "\x02" }), overlay),
		).toEqual({ type: "overlay-key", key: "\x02" });
	});

	test("ctrl-g detaches the live Bash call to the background", () => {
		expect(mapKey(key({ name: "g", ctrl: true }), idle)).toEqual({
			type: "background-live-tool",
		});
		expect(mapKey(key({ name: "g", ctrl: true }), busy)).toEqual({
			type: "background-live-tool",
		});
		// Plain "g" still types into the input.
		expect(mapKey(key({ name: "g", sequence: "g" }), idle)).toEqual({
			type: "insert",
			text: "g",
		});
	});
});
