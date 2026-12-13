#!/usr/bin/env bun
// Smoke test for src/ink/parse-keypress.ts: the INPUT escape parser (the inverse of
// termio/parser.ts), turning raw terminal bytes into ParsedKey / ParsedMouse /
// ParsedResponse via parseMultipleKeypresses(state, input). 0 DIRECT coverage before
// this (smoke-tui uses it only as a stdin->event helper, never asserts its output).
// Driven end-to-end through the public surface (parseKeypress/parseMouseEvent/
// parseTerminalResponse are internal); that is the right level: the classified
// ParsedInput is the contract. All expected shapes were verified empirically with a
// probe before pinning. Pins: printable + control chars (ctrl-letter, CR/LF/TAB/DEL/
// space), lone-ESC buffering + flush (the escape-vs-sequence disambiguation), arrows
// and Fn keys (FN_KEY_RE + keyName), modified nav (createNavKey + xterm modifiers),
// meta keys, CSI u (kitty: codepoint + modifier bits incl super), xterm modifyOtherKeys,
// SGR + X10 mouse (click/release as ParsedMouse, wheel stays ParsedKey), terminal
// responses (DA1/DA2/DECRPM/cursorPos/kittyFlags/OSC/XTVERSION) and the ? marker that
// keeps CSI c a keypress while CSI ? c is a DA1 response, bracketed paste (incl empty +
// split-feed IN_PASTE state), and the exported constants. ASCII-only source (control
// bytes only in \x literals).

import {
	DECRPM_STATUS,
	INITIAL_STATE,
	type KeyParseState,
	nonAlphanumericKeys,
	type ParsedInput,
	type ParsedKey,
	parseMultipleKeypresses,
} from "../src/termio/parse-keypress.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}
const eq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

const ESC = "\x1b";

// One-shot: feed input then flush (a lone trailing ESC is buffered by the parser
// to disambiguate it from a sequence; production flushes on a silence timer).
function P(input: string): ParsedInput[] {
	const [a, mid] = parseMultipleKeypresses(INITIAL_STATE, input);
	const [b] = parseMultipleKeypresses(mid, null);
	return [...a, ...b];
}
// First parsed item as a key.
const K = (input: string): ParsedKey => P(input)[0] as ParsedKey;
// Was every modifier flag off?
const noMods = (k: ParsedKey): boolean =>
	!k.ctrl && !k.meta && !k.shift && !k.option && !k.super;

function main(): void {
	// ---- printable single chars ----
	{
		const k = K("a");
		check("plain 'a' is name a with no modifiers", k.kind === "key" && k.name === "a" && noMods(k) && k.sequence === "a");
		check("plain 'A' is name a with shift", K("A").name === "a" && K("A").shift === true);
		check("a digit is name 'number'", K("5").name === "number");
		check("multi-char typed text is one key, empty name, full sequence", P("hello").length === 1 && K("hello").name === "" && K("hello").sequence === "hello");
	}

	// ---- control characters ----
	check("ctrl-a (0x01) is name a + ctrl", K("\x01").name === "a" && K("\x01").ctrl === true);
	check("ctrl-c (0x03) is name c + ctrl", K("\x03").name === "c" && K("\x03").ctrl === true);
	check("0x1f is name '_' + ctrl", K("\x1f").name === "_" && K("\x1f").ctrl === true);
	check("CR (0x0d) is 'return' and drops its raw field", K("\r").name === "return" && K("\r").raw === undefined);
	check("LF (0x0a) is 'enter'", K("\n").name === "enter");
	check("TAB (0x09) is 'tab'", K("\t").name === "tab");
	check("DEL (0x7f) is 'backspace'", K("\x7f").name === "backspace");
	check("BS (0x08) is 'backspace' keeping its sequence", K("\x08").name === "backspace" && K("\x08").sequence === "\x08");
	check(
		"repeated DEL bytes in one feed stay separate backspaces",
		eq(P("\x7f".repeat(4)).map((x) => (x as ParsedKey).name), [
			"backspace",
			"backspace",
			"backspace",
			"backspace",
		]),
	);
	check(
		"printable text followed by batched DEL separates text and backspaces",
		eq(
			P("abc\x7f\x7f").map((x) => ({
				name: (x as ParsedKey).name,
				sequence: (x as ParsedKey).sequence,
			})),
			[
				{ name: "", sequence: "abc" },
				{ name: "backspace", sequence: "\x7f" },
				{ name: "backspace", sequence: "\x7f" },
			],
		),
	);
	check(
		"repeated BS bytes in one feed stay separate backspaces",
		eq(P("\x08\x08").map((x) => (x as ParsedKey).name), [
			"backspace",
			"backspace",
		]),
	);
	check("space is 'space'", K(" ").name === "space" && noMods(K(" ")));

	// ---- lone-ESC buffering: the escape-vs-sequence disambiguation ----
	{
		const [items, st] = parseMultipleKeypresses(INITIAL_STATE, ESC);
		check("a lone ESC emits nothing and is buffered", items.length === 0 && st.incomplete === ESC);
		const [flushed] = parseMultipleKeypresses(st, null);
		check("flushing a buffered ESC emits a bare escape key", flushed.length === 1 && (flushed[0] as ParsedKey).name === "escape");
	}
	check("two ESC bytes split into two escape keys", eq(P(ESC + ESC).map((x) => (x as ParsedKey).name), ["escape", "escape"]));
	{
		// an escape sequence split across two feeds still resolves
		const [a, st] = parseMultipleKeypresses(INITIAL_STATE, `${ESC}[`);
		const [b] = parseMultipleKeypresses(st, "A");
		check("a partial sequence buffers (no key yet)", a.length === 0 && st.incomplete === `${ESC}[`);
		check("the completed sequence resolves to up on the next feed", b.length === 1 && (b[0] as ParsedKey).name === "up");
	}

	// ---- arrows / nav / Fn keys (FN_KEY_RE + keyName, carries .code) ----
	check("CSI A is up (code [A)", K(`${ESC}[A`).name === "up" && K(`${ESC}[A`).code === "[A" && noMods(K(`${ESC}[A`)));
	check("CSI B is down", K(`${ESC}[B`).name === "down");
	check("CSI C is right", K(`${ESC}[C`).name === "right");
	check("CSI D is left", K(`${ESC}[D`).name === "left");
	check("CSI H is home", K(`${ESC}[H`).name === "home");
	check("CSI F is end", K(`${ESC}[F`).name === "end");
	check("CSI 3~ is delete", K(`${ESC}[3~`).name === "delete");
	check("SS3 OP is f1 (code OP)", K(`${ESC}OP`).name === "f1" && K(`${ESC}OP`).code === "OP");
	check("CSI 15~ is f5", K(`${ESC}[15~`).name === "f5");
	check("CSI Z is shift-tab", K(`${ESC}[Z`).name === "tab" && K(`${ESC}[Z`).shift === true && K(`${ESC}[Z`).code === "[Z");

	// ---- modified navigation ----
	check("CSI 1;5C is ctrl-right (createNavKey path, no code)", K(`${ESC}[1;5C`).name === "right" && K(`${ESC}[1;5C`).ctrl === true && K(`${ESC}[1;5C`).code === undefined);
	check("CSI 1;2A is shift-up (FN_KEY modifier, keeps code)", K(`${ESC}[1;2A`).name === "up" && K(`${ESC}[1;2A`).shift === true && K(`${ESC}[1;2A`).code === "[A");
	check("CSI 1~ is home via the nav switch", K(`${ESC}[1~`).name === "home" && K(`${ESC}[1~`).code === undefined);
	check("CSI 5~ is pageup via the nav switch", K(`${ESC}[5~`).name === "pageup");

	// ---- meta (ESC + single char) ----
	{
		const k = K(`${ESC}a`);
		check("ESC + 'a' sets meta with no resolved name", k.meta === true && k.name === "" && !k.ctrl && !k.shift);
	}

	// ---- CSI u (kitty keyboard protocol): codepoint + modifier bits ----
	check("CSI 13;2u is shift+return", K(`${ESC}[13;2u`).name === "return" && K(`${ESC}[13;2u`).shift === true);
	check("CSI 27u is escape with no modifiers", K(`${ESC}[27u`).name === "escape" && noMods(K(`${ESC}[27u`)));
	check("CSI 97;9u is super+a (modifier bit 8)", K(`${ESC}[97;9u`).name === "a" && K(`${ESC}[97;9u`).super === true && !K(`${ESC}[97;9u`).ctrl);
	{
		const k = K(`${ESC}[97;7u`);
		check("CSI 97;7u is ctrl+alt+a (bits 4|2)", k.name === "a" && k.ctrl === true && k.meta === true && !k.shift);
	}
	check("CSI 57403u is kitty numpad key '4'", K(`${ESC}[57403u`).name === "4");

	// ---- xterm modifyOtherKeys: ESC [ 27 ; mod ; keycode ~ (param order reversed) ----
	check("CSI 27;2;13~ is shift+return", K(`${ESC}[27;2;13~`).name === "return" && K(`${ESC}[27;2;13~`).shift === true);

	// ---- mouse: SGR press/release -> ParsedMouse, wheel -> ParsedKey ----
	check("SGR press is a ParsedMouse (button/col/row, press)", eq(P(`${ESC}[<0;5;10M`), [{ kind: "mouse", button: 0, action: "press", col: 5, row: 10, sequence: `${ESC}[<0;5;10M` }]));
	check("SGR m terminator is a release", eq(P(`${ESC}[<0;5;10m`), [{ kind: "mouse", button: 0, action: "release", col: 5, row: 10, sequence: `${ESC}[<0;5;10m` }]));
	check("SGR wheel-up stays a key (name wheelup)", K(`${ESC}[<64;5;10M`).kind === "key" && K(`${ESC}[<64;5;10M`).name === "wheelup");
	check("SGR wheel-down stays a key (name wheeldown)", K(`${ESC}[<65;5;10M`).name === "wheeldown");
	// X10 (Termius) has no 'm' terminator: wheel codes 64/65 share the release
	// bit, so they parse as x10 releases; the entry layer disambiguates by
	// drag state (release while dragging = copy, otherwise = scroll).
	check("X10 CSI M wheel-up byte resolves to an x10 release", eq(P(`${ESC}[M\x60\x21\x21`), [{ kind: "mouse", button: 64, action: "release", col: 1, row: 1, sequence: `${ESC}[M\x60\x21\x21`, x10: true }]));
	check("X10 CSI M wheel-down byte resolves to an x10 release", eq(P(`${ESC}[M\x61\x21\x21`), [{ kind: "mouse", button: 65, action: "release", col: 1, row: 1, sequence: `${ESC}[M\x61\x21\x21`, x10: true }]));

	// ---- orphan mouse (ESC flushed under load → bare tails must not hit prompt) ----
	{
		const orphan = P("[<0;5;10M");
		check(
			"orphan [<btn;col;rowM is re-synthesized as mouse (not text)",
			orphan.length === 1 && orphan[0]!.kind === "mouse" && (orphan[0] as { col: number }).col === 5,
		);
	}
	{
		// Screenshot panic: flood of bare motion events after ESC was lost.
		const flood =
			"35;53;18M35;51;33M35;51;34M35;51;35M35;51;36M35;51;37M";
		const out = P(flood);
		const keySeqs = out
			.filter((x): x is ParsedKey => x.kind === "key")
			.map((x) => x.sequence ?? "");
		check(
			"bare mouse flood emits only mouse events (no prompt garbage key)",
			out.length >= 2 &&
				out.every((x) => x.kind === "mouse") &&
				!keySeqs.some((s) => s.includes(";")),
		);
	}
	{
		const mixed = P("svelka35;51;33M35;51;34M");
		const mice = mixed.filter((x) => x.kind === "mouse");
		const keys = mixed.filter((x) => x.kind === "key") as ParsedKey[];
		check("prefix text kept, mouse flood stripped from mixed token", mice.length === 2);
		check(
			"leftover after strip is plain svelka (no ;M garbage)",
			keys.length === 1 && keys[0]!.sequence === "svelka",
		);
	}
	{
		// Lone bare "1;2;3M" is plausible typed text — do not swallow.
		const lone = P("1;2;3M");
		check(
			"lone bare low-button 1;2;3M stays typed text",
			lone.length === 1 &&
				lone[0]!.kind === "key" &&
				(lone[0] as ParsedKey).sequence === "1;2;3M",
		);
	}

	// ---- terminal responses (syntactically distinct from key input) ----
	check("CSI ?1;2c is a DA1 response", eq(P(`${ESC}[?1;2c`), [{ kind: "response", sequence: `${ESC}[?1;2c`, response: { type: "da1", params: [1, 2] } }]));
	check("CSI ?c is a DA1 response with empty params", eq(P(`${ESC}[?c`), [{ kind: "response", sequence: `${ESC}[?c`, response: { type: "da1", params: [] } }]));
	// the ? marker is load-bearing: without it, CSI c is a keypress (rxvt shift-right), not a response
	check("CSI c WITHOUT ? is a keypress, not a response", K(`${ESC}[c`).kind === "key" && K(`${ESC}[c`).name === "right" && K(`${ESC}[c`).shift === true);
	check("CSI ?2026;1$y is a DECRPM response", eq((P(`${ESC}[?2026;1$y`)[0] as { response: unknown }).response, { type: "decrpm", mode: 2026, status: 1 }));
	check("CSI ?10;20R is a cursor-position response", eq((P(`${ESC}[?10;20R`)[0] as { response: unknown }).response, { type: "cursorPosition", row: 10, col: 20 }));
	check("CSI ?5u is a kitty-keyboard flags response", eq((P(`${ESC}[?5u`)[0] as { response: unknown }).response, { type: "kittyKeyboard", flags: 5 }));
	check("CSI >0;276;0c is a DA2 response", eq((P(`${ESC}[>0;276;0c`)[0] as { response: unknown }).response, { type: "da2", params: [0, 276, 0] }));
	check("OSC 11 reply is an osc response (code + data)", eq((P(`${ESC}]11;rgb:0000/0000/0000\x07`)[0] as { response: unknown }).response, { type: "osc", code: 11, data: "rgb:0000/0000/0000" }));
	check("DCS XTVERSION reply parses the terminal name", eq((P(`${ESC}P>|ghostty 1.0${ESC}\\`)[0] as { response: unknown }).response, { type: "xtversion", name: "ghostty 1.0" }));

	// ---- bracketed paste ----
	check("a bracketed paste yields one pasted key with the inner text", eq(P(`${ESC}[200~hello${ESC}[201~`).map((x) => ({ name: (x as ParsedKey).name, pasted: (x as ParsedKey).isPasted, seq: (x as ParsedKey).sequence })), [{ name: "", pasted: true, seq: "hello" }]));
	check(
		"DEL inside bracketed paste stays literal paste content",
		eq(
			P(`${ESC}[200~a\x7fb${ESC}[201~`).map((x) => ({
				pasted: (x as ParsedKey).isPasted,
				seq: (x as ParsedKey).sequence,
			})),
			[{ pasted: true, seq: "a\x7fb" }],
		),
	);
	check("an empty paste still emits a pasted key", K(`${ESC}[200~${ESC}[201~`).isPasted === true && K(`${ESC}[200~${ESC}[201~`).sequence === "");
	{
		// paste split across feeds: open enters IN_PASTE, close emits
		const [a, st]: [ParsedInput[], KeyParseState] = parseMultipleKeypresses(INITIAL_STATE, `${ESC}[200~hel`);
		check("paste open buffers content and enters IN_PASTE", a.length === 0 && st.mode === "IN_PASTE" && st.pasteBuffer === "hel");
		const [b, st2] = parseMultipleKeypresses(st, `lo${ESC}[201~`);
		check("paste close emits the joined content and exits paste", b.length === 1 && (b[0] as ParsedKey).sequence === "hello" && st2.mode === "NORMAL");
	}

	// ---- batching: multiple sequences in one feed ----
	check("two arrows in one feed produce two keys", eq(P(`${ESC}[A${ESC}[B`).map((x) => (x as ParsedKey).name), ["up", "down"]));

	// ---- exported constants ----
	check("DECRPM_STATUS pins the DEC private-mode status codes", eq(DECRPM_STATUS, { NOT_RECOGNIZED: 0, SET: 1, RESET: 2, PERMANENTLY_SET: 3, PERMANENTLY_RESET: 4 }));
	check("nonAlphanumericKeys includes the named keys", ["escape", "backspace", "up", "down", "home", "end", "pageup", "pagedown", "delete", "insert", "tab", "f1", "f5", "f12", "wheelup", "wheeldown", "mouse"].every((n) => nonAlphanumericKeys.includes(n)));
	check("nonAlphanumericKeys excludes single-char printables", !nonAlphanumericKeys.some((n) => n.length === 1));

	console.error(`\nsmoke-parse-keypress: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
