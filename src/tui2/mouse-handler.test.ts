import { describe, expect, test } from "bun:test";
import {
	findUrlInLine,
	handleMouseEvent,
	initialMouseDragState,
	isWireTriggerClick,
	type MouseDragState,
	markDragMoved,
	remapDragContent,
	retargetDragToPointer,
} from "./mouse-handler.ts";
import { contentSpanToScreen } from "./mouse-selection.ts";

const press = (row: number, col: number, button = 0): Parameters<typeof handleMouseEvent>[1] => ({
	kind: "mouse",
	button,
	action: "press",
	row,
	col,
	sequence: "",
});
const motion = (row: number, col: number): Parameters<typeof handleMouseEvent>[1] => ({
	kind: "mouse",
	button: 0x20,
	action: "press",
	row,
	col,
	sequence: "",
});
const release = (row: number, col: number): Parameters<typeof handleMouseEvent>[1] => ({
	kind: "mouse",
	button: 0,
	action: "release",
	row,
	col,
	sequence: "",
});
const x10Release = (row: number, col: number): Parameters<typeof handleMouseEvent>[1] => ({
	kind: "mouse",
	button: 0x40,
	action: "release",
	row,
	col,
	sequence: "",
	x10: true,
});

const LINES = [
	"first message line",
	"second message line",
	"third message line",
	"Thinking…",
	"Tool: Bash",
	`${" ".repeat(60)}4:38 PM`,
	"image card [× remove] [Image #1]",
];

const deps = (overlayOpen = false, fullTracking = true, copyOnSelect = false) => ({
	width: 80,
	plainLines: LINES,
	// Bottom of the transcript: no rows scrolled off above the viewport.
	scrollOffsetRows: 0,
	overlayOpen,
	fullTracking,
	copyOnSelect,
});

const depsWithLines = (plainLines: string[], copyOnSelect = false) => ({
	width: 80,
	plainLines,
	scrollOffsetRows: 0,
	overlayOpen: false,
	fullTracking: true,
	copyOnSelect,
});

const effectsOf = (r: { effects: { type: string }[] }) => r.effects.map((e) => e.type);

describe("mouse drag copy", () => {
	test("copies only selected columns in either direction", () => {
		for (const [start, end] of [[7, 10], [10, 7]]) {
			const d = depsWithLines(["alpha beta gamma"], true);
			let state = handleMouseEvent(initialMouseDragState(), press(1, start!), d).state;
			state = handleMouseEvent(state, motion(1, end!), d).state;
			const result = handleMouseEvent(state, release(1, end!), d);
			expect(result.effects).toContainEqual({ type: "copy", text: "beta", from: 1, to: 1, fromCol: 7, toCol: 10 });
		}
	});

	test("preserves indentation, selected spaces and empty lines", () => {
		const d = depsWithLines(["    code()  ", "", "  next"], true);
		let state = handleMouseEvent(initialMouseDragState(), press(1, 1), d).state;
		state = handleMouseEvent(state, motion(3, 4), d).state;
		expect(handleMouseEvent(state, release(3, 4), d).effects).toContainEqual({
			type: "copy", text: "    code()  \n\n  ne", from: 1, to: 3, fromCol: 1, toCol: 4,
		});
	});

	test("copies the anchored text even when the frame below it changed during the drag", () => {
		// WYSIWYG: the copy comes from the rows the content anchor is on NOW. The
		// removed frame-identity guard used to drop the copy entirely whenever the
		// transcript had scrolled or streamed mid-drag.
		const d = depsWithLines(["original"], true);
		let state = handleMouseEvent(initialMouseDragState(), press(1, 1), d).state;
		state = handleMouseEvent(state, motion(1, 4), d).state;
		const result = handleMouseEvent(state, release(1, 4), { ...d, plainLines: ["replaced"] });
		expect(result.effects).toContainEqual({
			type: "copy",
			text: "repl",
			from: 1,
			to: 1,
			fromCol: 1,
			toCol: 4,
		});
		expect(result.state.start).toBeNull();
	});

	test("scrolling during a drag keeps the selection on the same TEXT", () => {
		const frame = ["alpha", "bravo", "charlie", "delta", "echo"];
		const d = depsWithLines(frame, true);
		// Press on screen row 2 while the transcript sits at the bottom (offset 0).
		let state = handleMouseEvent(initialMouseDragState(), press(2, 1), d).state;
		expect(state.contentSpan).toEqual({ from: 2, to: 2, fromCol: 1, toCol: 1 });

		// The user scrolls up by one row, so the same text now sits one row LOWER
		// on screen. The moving end (still on screen row 2) therefore covers
		// content row 1, and the highlight moves with the text instead of staying
		// glued to the row under the pointer.
		// The frame that offset -1 actually commits: one extra row above, so the
		// anchored text really is one row lower on screen.
		const scrolled = {
			...d,
			scrollOffsetRows: -1,
			plainLines: ["earlier", ...frame],
		};
		state = handleMouseEvent(state, motion(2, 4), scrolled).state;
		// Anchor content row 2 ("bravo", col 1) → moving end content row 1 (col 4).
		expect(state.contentSpan).toEqual({ from: 1, to: 2, fromCol: 4, toCol: 1 });

		const r = handleMouseEvent(state, release(2, 4), scrolled);
		const copy = r.effects.find((e) => e.type === "copy");
		expect(copy).toBeDefined();
		if (copy?.type === "copy") {
			// Content rows 1..2 project onto screen rows 2..3, so the highlight and
			// the copied text are the SAME text the drag covered, one row lower.
			expect(copy.text).toBe("ha\nb");
			expect(copy.from).toBe(2);
			expect(copy.to).toBe(3);
			expect(copy.fromCol).toBe(4);
			expect(copy.toCol).toBe(1);
		}
	});

	test("scrolling marks the drag as moved, so release is a selection not a click", () => {
		const state = handleMouseEvent(initialMouseDragState(), press(2, 1), depsWithLines(["a", "b"], true)).state;
		expect(state.moved).toBe(false);
		expect(markDragMoved(state).moved).toBe(true);
		// A drag that never started stays untouched (a wheel tick is not a drag).
		expect(markDragMoved(initialMouseDragState()).moved).toBe(false);
	});

	describe("retargetDragToPointer", () => {
		// Press on screen row 10 at offset 0, dragged down to screen row 14.
		const dragged: MouseDragState = {
			start: { row: 10, col: 1 },
			span: null,
			contentAnchor: { row: 10, col: 1 },
			contentSpan: { from: 10, to: 14, fromCol: 1, toCol: 20 },
			held: null,
			pointer: { row: 14, col: 20 },
			moved: true,
		};

		test("the dragged end follows the text under a still pointer as the view scrolls", () => {
			// Scrolling down 3 rows brings content row 17 under screen row 14.
			expect(retargetDragToPointer(dragged, 3).contentSpan).toEqual({ from: 10, to: 17, fromCol: 1, toCol: 20 });
		});

		test("scrolling up past the anchor flips the selection above it instead of sticking", () => {
			// Offset -8 puts content row 6 under the pointer: the selection now runs
			// from row 6 up to the anchor. The old shift-based extension clamped at
			// the anchor and left the highlight stuck on the original text.
			expect(retargetDragToPointer(dragged, -8).contentSpan).toEqual({ from: 6, to: 10, fromCol: 20, toCol: 1 });
		});

		test("a pointer past the transcript edge selects to that edge's line boundary", () => {
			const above = { ...dragged, pointer: { row: 1, col: 40 } };
			expect(retargetDragToPointer(above, 0, { first: 3, last: 20 }).contentSpan).toEqual({ from: 3, to: 10, fromCol: 1, toCol: 1 });
			const below = { ...dragged, pointer: { row: 28, col: 5 } };
			expect(retargetDragToPointer(below, 0, { first: 3, last: 20 }).contentSpan).toEqual({
				from: 10,
				to: 20,
				fromCol: 1,
				toCol: Number.POSITIVE_INFINITY,
			});
		});

		test("no drag, or nothing moved, returns the same state object", () => {
			const fresh = initialMouseDragState();
			expect(retargetDragToPointer(fresh, 5)).toBe(fresh);
			expect(retargetDragToPointer(dragged, 0)).toBe(dragged);
		});
	});

	test("release copies only transcript rows when the drag ran past the transcript", () => {
		const lines = ["peers", "banner", "one", "two", "three", "> composer"];
		const d = { ...depsWithLines(lines, true), transcriptRows: { first: 3, last: 5 } };
		let state = handleMouseEvent(initialMouseDragState(), press(4, 1), d).state;
		state = handleMouseEvent(state, motion(1, 3), d).state;
		const r = handleMouseEvent(state, release(1, 3), d);
		const copy = r.effects.find((e) => e.type === "copy");
		expect(copy && "text" in copy ? copy.text : null).toBe("one\nt");
	});

	test("a selection scrolled entirely out of view copies nothing", () => {
		const d = depsWithLines(["alpha", "bravo"], true);
		let state = handleMouseEvent(initialMouseDragState(), press(1, 1), d).state;
		state = handleMouseEvent(state, motion(2, 3), d).state;
		// The window moved far past the anchored rows.
		const far = { ...d, scrollOffsetRows: 500 };
		const r = handleMouseEvent(state, release(2, 3), far);
		expect(r.effects).toEqual([]);
	});
	test("bare click never copies: press+release without motion", () => {
		let state: MouseDragState = initialMouseDragState();
		state = handleMouseEvent(state, press(2, 5), deps(false, true, true)).state;
		const r = handleMouseEvent(state, release(2, 5), deps(false, true, true));
		expect(effectsOf(r)).not.toContain("copy");
		expect(r.state.start).toBeNull();
	});

	test("full mode no longer copies on drag (copy requires /mouse copy)", () => {
		let state: MouseDragState = initialMouseDragState();
		state = handleMouseEvent(state, press(1, 1), deps(false, true, false)).state;
		state = handleMouseEvent(state, motion(3, 10), deps(false, true, false)).state;
		const r = handleMouseEvent(state, release(3, 10), deps(false, true, false));
		expect(effectsOf(r)).not.toContain("copy");
		expect(r.state.start).toBeNull();
		expect(r.state.span).toBeNull();
	});

	test("copy mode drag copies the plain lines on release", () => {
		let state: MouseDragState = initialMouseDragState();
		state = handleMouseEvent(state, press(1, 1), deps(false, true, true)).state;
		state = handleMouseEvent(state, motion(3, 10), deps(false, true, true)).state;
		const r = handleMouseEvent(state, release(3, 10), deps(false, true, true));
		const copy = r.effects.find((e) => e.type === "copy");
		expect(copy).toBeDefined();
		if (copy?.type === "copy") {
			expect(copy.text).toBe("first message line\nsecond message line\nthird mess");
			expect(copy.from).toBe(1);
			expect(copy.to).toBe(3);
		}
	});

	test("single-row drag copies that one row in copy mode", () => {
		let state: MouseDragState = initialMouseDragState();
		state = handleMouseEvent(state, press(2, 1), deps(false, true, true)).state;
		state = handleMouseEvent(state, motion(2, 20), deps(false, true, true)).state;
		const r = handleMouseEvent(state, release(2, 20), deps(false, true, true));
		const copy = r.effects.find((e) => e.type === "copy");
		expect(copy).toBeDefined();
		if (copy?.type === "copy") expect(copy.text).toBe("second message line");
	});

	test("drag state resets after release", () => {
		let state: MouseDragState = initialMouseDragState();
		state = handleMouseEvent(state, press(1, 1), deps(false, true, true)).state;
		state = handleMouseEvent(state, motion(2, 5), deps(false, true, true)).state;
		const r = handleMouseEvent(state, release(2, 5), deps(false, true, true));
		expect(r.state.start).toBeNull();
		expect(r.state.span).toBeNull();
		expect(r.state.moved).toBe(false);
	});

	test("no copy when full tracking is off (native terminal selection)", () => {
		let state: MouseDragState = initialMouseDragState();
		state = handleMouseEvent(state, press(1, 1), deps(false, false, true)).state;
		state = handleMouseEvent(state, motion(3, 10), deps(false, false, true)).state;
		const r = handleMouseEvent(state, release(3, 10), deps(false, false, true));
		expect(effectsOf(r)).not.toContain("copy");
	});

	test("copy preserves visible text without guessing which characters are chrome", () => {
		const chromeLines = [
			"⠋ Thinking…",
			"real message ···· with content",
			`${" ".repeat(50)}4:38 PM`,
			"",
		];
		let state: MouseDragState = initialMouseDragState();
		state = handleMouseEvent(state, press(1, 1), depsWithLines(chromeLines, true)).state;
		state = handleMouseEvent(state, motion(4, 10), depsWithLines(chromeLines, true)).state;
		const r = handleMouseEvent(state, release(4, 10), depsWithLines(chromeLines, true));
		const copy = r.effects.find((e) => e.type === "copy");
		expect(copy).toBeDefined();
		if (copy?.type === "copy") {
			expect(copy.text).toBe(chromeLines.join("\n"));
		}
	});
});

describe("click interactions", () => {
	test("timestamp click cycles the date stage", () => {
		let state = initialMouseDragState();
		state = handleMouseEvent(state, press(6, 65), deps()).state;
		const r = handleMouseEvent(state, release(6, 65), deps());
		expect(effectsOf(r)).toContain("timestamp-cycle");
	});

	// A mode that only routes clicks (handler given fullTracking=false, e.g. a
	// caller that opts out of drag handling entirely) must still deliver a
	// discrete press to the Thinking/timestamp handlers. The live TUI's `select`
	// mode now passes fullTracking=true (see usesNakataSelection), so this pins
	// the click-only contract for any future caller of that shape.
	describe("click-only handler (fullTracking=false) still routes clicks", () => {
		const selectDeps = (plainLines: string[]) => ({
			width: 80,
			plainLines,
			scrollOffsetRows: 0,
			overlayOpen: false,
			fullTracking: false,
			copyOnSelect: false,
		});

		test("Thinking header click folds in select mode", () => {
			const lines = ["message", "✻ Thinking… ▸"];
			const r = handleMouseEvent(initialMouseDragState(), press(2, 2), selectDeps(lines));
			expect(effectsOf(r)).toContain("toggle-thinking");
		});

		test("timestamp click cycles the date stage in select mode", () => {
			const r = handleMouseEvent(initialMouseDragState(), press(6, 65), {
				width: 80,
				plainLines: LINES,
				scrollOffsetRows: 0,
				overlayOpen: false,
				fullTracking: false,
				copyOnSelect: false,
			});
			expect(effectsOf(r)).toContain("timestamp-cycle");
		});

		test("x10 wheel still scrolls in select mode (fullTracking off)", () => {
			// In select mode the wheel is delivered either as a keymap arrow (1007h
			// remap, covered by scroll-contract) or, on X10 terminals, as a release
			// with button 0x40 handled here; both scroll and neither needs full
			// tracking.
			const r = handleMouseEvent(initialMouseDragState(), x10Release(5, 5), selectDeps(["a", "b"]));
			expect(effectsOf(r)).toContain("scroll");
		});
	});

	test("click on message body is a no-op", () => {
		let state = initialMouseDragState();
		state = handleMouseEvent(state, press(1, 5), deps()).state;
		const r = handleMouseEvent(state, release(1, 5), deps());
		expect(effectsOf(r)).toEqual([]);
	});

	test("thinking header click folds thinking", () => {
		const lines = ["message", "✻ Thinking… ▸"];
		let state = initialMouseDragState();
		state = handleMouseEvent(state, press(2, 2), depsWithLines(lines)).state;
		const r = handleMouseEvent(state, release(2, 2), depsWithLines(lines));
		expect(effectsOf(r)).toContain("toggle-thinking");
	});

	test("eva and pikachu theme spinner glyphs on live Thinking header still fold", () => {
		for (const glyph of ["◐", "◓", "◑", "◒", "⚡", "✦", "ϟ", "✧"]) {
			const lines = [`  ▎  ${glyph} Thinking… · 12.3s ▸`];
			const st = handleMouseEvent(initialMouseDragState(), press(1, 10), depsWithLines(lines)).state;
			const r = handleMouseEvent(st, release(1, 10), depsWithLines(lines));
			expect(effectsOf(r), `glyph ${glyph}`).toContain("toggle-thinking");
		}
		const expanded = ["  ▎  ◒ Thinking · 69.9s ▾"];
		const st = handleMouseEvent(initialMouseDragState(), press(1, 10), depsWithLines(expanded)).state;
		expect(effectsOf(handleMouseEvent(st, release(1, 10), depsWithLines(expanded)))).toContain("toggle-thinking");
	});

	test("semantic activity whole-row click toggles details", () => {
		const lines = ["● Inspecting Wire runtime ▸", "  4 files read · 2 searches"];
		const st = handleMouseEvent(initialMouseDragState(), press(1, 12), depsWithLines(lines)).state;
		const r = handleMouseEvent(st, release(1, 12), depsWithLines(lines));
		expect(effectsOf(r)).toContain("toggle-tool");
	});

	test("collapsed Bash $ cmd row click emits toggle-tool", () => {
		const lines = ["     ● $ ls -la /tmp  3 lines · 250ms ▸"];
		const st = handleMouseEvent(initialMouseDragState(), press(1, 12), depsWithLines(lines)).state;
		const r = handleMouseEvent(st, release(1, 12), depsWithLines(lines));
		expect(effectsOf(r)).toContain("toggle-tool");
	});

	test("row without detail chevron has no fake click action", () => {
		const r = handleMouseEvent(initialMouseDragState(), press(1, 4), depsWithLines(["✻ Thinking…"]));
		expect(effectsOf(r)).not.toContain("toggle-thinking");
	});

	test("clicking Thinking on the live TUI3 activity status bar above composer toggles thinking", () => {
		const bar = "   +✦✦─···· Thinking…                                  1:19  esc interrupt  ";
		const escCol = bar.indexOf("esc interrupt") + 1;
		// Clicking on scanner/Thinking… toggles thinking
		let st = handleMouseEvent(initialMouseDragState(), press(1, 15), depsWithLines([bar])).state;
		expect(effectsOf(handleMouseEvent(st, release(1, 15), depsWithLines([bar])))).toContain("toggle-thinking");
		// Clicking on "esc interrupt" must not toggle thinking
		st = handleMouseEvent(initialMouseDragState(), press(1, escCol + 2), depsWithLines([bar])).state;
		expect(effectsOf(handleMouseEvent(st, release(1, escCol + 2), depsWithLines([bar])))).not.toContain("toggle-thinking");
	});

	test("bare click on Thinking still folds without coupling to copy mode", () => {
		const lines = ["✻ Thinking… ▸"];
		let state = initialMouseDragState();
		state = handleMouseEvent(state, press(1, 2), depsWithLines(lines, true)).state;
		const r = handleMouseEvent(state, release(1, 2), depsWithLines(lines, true));
		expect(effectsOf(r)).toContain("toggle-thinking");
		expect(effectsOf(r)).not.toContain("copy");
	});


	test("non-expandable Compact headers have no misleading click action", () => {
		const marked = ["✓ Compact", "✗ Compact", "● Compact"];
		marked.forEach((_, i) => {
			const r = handleMouseEvent(initialMouseDragState(), press(i + 1, 2), depsWithLines(marked));
			expect(effectsOf(r)).not.toContain("toggle-tool");
		});
	});

	test("attachment remove handle strips the card", () => {
		const st = handleMouseEvent(initialMouseDragState(), press(7, 2), deps()).state;
		const r = handleMouseEvent(st, release(7, 2), deps());
		const remove = r.effects.find((e) => e.type === "remove-attachment");
		expect(remove).toBeDefined();
		if (remove?.type === "remove-attachment") {
			expect(remove.n).toBe(1);
			expect(remove.kind).toBe("Image");
		}
	});
});

describe("overlay cancel zone", () => {
	test("top-right click interrupts the overlay", () => {
		const st = handleMouseEvent(initialMouseDragState(), press(1, 78), deps(true)).state;
		const r = handleMouseEvent(st, release(1, 78), deps(true));
		expect(effectsOf(r)).toContain("interrupt");
	});

	test("overlay click outside the cancel zone is a no-op", () => {
		const r = handleMouseEvent(initialMouseDragState(), press(5, 40), deps(true));
		expect(effectsOf(r)).toEqual([]);
	});
});

describe("X10 wheel", () => {
	test("release without a drag scrolls up one line (wheel-up code)", () => {
		const r = handleMouseEvent(initialMouseDragState(), x10Release(3, 5), deps());
		expect(effectsOf(r)).toContain("scroll");
		const scroll = r.effects.find((e) => e.type === "scroll");
		// One line per wheel tick: smooth line-by-line scroll.
		if (scroll?.type === "scroll") expect(scroll.delta).toBe(1);
	});

	test("wheel-down code scrolls down one line", () => {
		const r = handleMouseEvent(initialMouseDragState(), x10Release(3, 5), deps());
		const scroll = r.effects.find((e) => e.type === "scroll");
		if (scroll?.type === "scroll") expect(scroll.delta).toBe(1);
	});

	test("X10 button-3 release finishes an active drag and copies in copy mode", () => {
		const x10Btn3: Parameters<typeof handleMouseEvent>[1] = {
			kind: "mouse",
			button: 3,
			action: "release",
			row: 3,
			col: 6,
			sequence: "",
			x10: true,
		};
		// Orphan button-3 release when idle must NOT scroll.
		expect(handleMouseEvent(initialMouseDragState(), x10Btn3, deps(false, true, true)).effects).toEqual([]);

		// Press -> drag -> X10 button-3 release copies the dragged span and holds it.
		const d = deps(false, true, true);
		let st = handleMouseEvent(initialMouseDragState(), { ...press(1, 1), x10: true }, d).state;
		st = handleMouseEvent(st, { ...motion(2, 6), x10: true }, d).state;
		const finished = handleMouseEvent(st, x10Btn3, d);
		expect(finished.state.start).toBeNull();
		expect(finished.state.held).toMatchObject({ from: 1, to: 2 });
		const copy = finished.effects.find((e) => e.type === "copy");
		expect(copy && "text" in copy ? copy.text : null).toBe("first message line\nsecond");
	});

	test("multi-screen drag scrolling down copies off-screen top lines via getTranscriptContentLines", () => {
		const fullLines = Array.from({ length: 40 }, (_, i) => `line-${i + 1}`);
		const contentBias = 3; // screen row 2 + offset 1 = content row 3 => line-1 (index 0)
		// Press on screen row 2 at scrollOffsetRows=1 (contentRow=3 => line-1),
		// then view scrolls down 20 rows (scrollOffsetRows=21) so line-1..20 are off-screen above.
		const startDeps = {
			width: 80,
			plainLines: ["hdr", ...fullLines.slice(0, 10)],
			scrollOffsetRows: 1,
			transcriptRows: { first: 2, last: 11 },
			overlayOpen: false,
			fullTracking: true,
			copyOnSelect: true,
			getTranscriptContentLines: () => fullLines,
			contentBias,
		};
		let st = handleMouseEvent(initialMouseDragState(), press(2, 1), startDeps).state;
		const afterScrollDeps = {
			...startDeps,
			plainLines: ["hdr", ...fullLines.slice(20, 30)],
			scrollOffsetRows: 21,
		};
		st = handleMouseEvent(st, motion(5, 7), afterScrollDeps).state;
		const r = handleMouseEvent(st, release(5, 7), afterScrollDeps);
		const copy = r.effects.find((e) => e.type === "copy");
		expect(copy && "text" in copy ? copy.text.split("\n")[0] : null).toBe("line-1");
		expect(copy && "text" in copy ? copy.text.split("\n").at(-1) : null).toBe("line-24");
		expect(copy && "text" in copy ? copy.text.split("\n").length : 0).toBe(24);
	});
});

describe("finished selection stays on its text (held)", () => {
	// press row 2 → drag to row 3 → release, at the bottom of the transcript.
	const drag = (copyOnSelect: boolean) => {
		let st = handleMouseEvent(initialMouseDragState(), press(2, 1), deps(false, true, copyOnSelect)).state;
		st = handleMouseEvent(st, motion(3, 5), deps(false, true, copyOnSelect)).state;
		return handleMouseEvent(st, release(3, 5), deps(false, true, copyOnSelect)).state;
	};

	for (const copyOnSelect of [false, true]) {
		test(`release keeps the span in content rows (copyOnSelect=${copyOnSelect})`, () => {
			const st = drag(copyOnSelect);
			expect(st.start).toBeNull();
			expect(st.contentSpan).toBeNull();
			expect(st.held).toMatchObject({ from: 2, to: 3 });
		});
	}

	test("scrolling after release moves the highlight with the text, both directions", () => {
		const held = drag(false).held!;
		// View scrolled up 10 rows: 10 fewer rows are above the viewport, so the
		// same content rows now sit 10 screen rows lower than they did at the bottom.
		expect(contentSpanToScreen(held, 0, 1, 40)).toMatchObject({ from: 2, to: 3 });
		expect(contentSpanToScreen(held, -10, 1, 40)).toMatchObject({ from: 12, to: 13 });
		// Scrolled back down past it: off-screen means no highlight, never a wrong row.
		expect(contentSpanToScreen(held, 5, 1, 40)).toBeNull();
	});

	test("the next press ends the old selection", () => {
		const st = drag(false);
		expect(st.held).not.toBeNull();
		const after = handleMouseEvent(st, press(5, 1), deps()).state;
		expect(after.held).toBeNull();
	});

	test("a bare click without a drag never leaves a held selection", () => {
		let st = handleMouseEvent(initialMouseDragState(), press(2, 1), deps()).state;
		st = handleMouseEvent(st, release(2, 1), deps()).state;
		expect(st.held).toBeNull();
	});

	test("layout changes above remap the held selection too", () => {
		const st = remapDragContent(drag(false), (row) => row + 20);
		expect(st.held).toMatchObject({ from: 22, to: 23 });
	});

	test("remap leaves a state without a held selection untouched", () => {
		const st = initialMouseDragState();
		expect(remapDragContent(st, (row) => row + 20)).toBe(st);
	});
});

describe("click-to-copy URL fallback", () => {
	test("findUrlInLine extracts single URL on line regardless of col", () => {
		expect(findUrlInLine("see https://cdn.example.com/abc.jpg for image")).toBe("https://cdn.example.com/abc.jpg");
		expect(findUrlInLine("open file:///Users/dev/test.ts now")).toBe("file:///Users/dev/test.ts");
		expect(findUrlInLine("no url here")).toBeNull();
	});

	test("findUrlInLine picks closest URL when multiple exist", () => {
		const line = "first https://a.com second https://b.com";
		expect(findUrlInLine(line, 10)).toBe("https://a.com");
		expect(findUrlInLine(line, 32)).toBe("https://b.com");
	});

	test("clicking on a line with a URL emits copy-url effect", () => {
		const lines = ["check this out:", "https://cdn.example.com/preview.jpg", "end of message"];
		let state = initialMouseDragState();
		state = handleMouseEvent(state, press(2, 5), depsWithLines(lines)).state;
		const r = handleMouseEvent(state, release(2, 5), depsWithLines(lines));
		const copyEffect = r.effects.find((e) => e.type === "copy-url");
		expect(copyEffect).toBeDefined();
		if (copyEffect?.type === "copy-url") {
			expect(copyEffect.url).toBe("https://cdn.example.com/preview.jpg");
		}
	});
});

describe("wire trigger and session panel click handling", () => {
	test("isWireTriggerClick matches footer wire pill and top peers badge without misfiring on neighbors", () => {
		const footer = "  ⏵⏵ bypass permissions  ~/Projects/app          ● wire · 9 ▾  38k  svelka  ";
		const wireStart = footer.indexOf("● wire") + 1;
		expect(isWireTriggerClick(footer, wireStart)).toBe(true);
		expect(isWireTriggerClick(footer, wireStart + 5)).toBe(true);
		expect(isWireTriggerClick(footer, footer.indexOf("▾") + 1)).toBe(true);
		expect(isWireTriggerClick(footer, 5)).toBe(false);
		expect(isWireTriggerClick(footer, footer.indexOf("svelka") + 2)).toBe(false);

		const openFooter = "  ⏵⏵ bypass permissions  ~/Projects/app          ● wire · 9 ▴  38k  svelka  ";
		expect(isWireTriggerClick(openFooter, openFooter.indexOf("● wire") + 4)).toBe(true);

		const legacyFooter = "shift+tab mode · wire ● 2 · claude";
		expect(isWireTriggerClick(legacyFooter, legacyFooter.indexOf("wire ●") + 2)).toBe(true);

		const badge = "   ● peers · 4 online ▾   Alt+P open · /wire peers";
		expect(isWireTriggerClick(badge, 6)).toBe(true);
		expect(isWireTriggerClick("just talking about wire protocols in chat", 22)).toBe(false);
	});

	test("same-cell and 1-cell jitter motion on chrome tabs/wire button never swallows the click", () => {
		const plainLines = [
			" ▎ Active session ×  Other session │ Third   + ",
			"transcript line",
			"  shift+tab mode    ● wire · 3 ▾   nocturne  ",
		];
		const d = {
			width: 60,
			plainLines,
			scrollOffsetRows: 0,
			overlayOpen: false,
			fullTracking: true,
			copyOnSelect: true,
			sessionTabsHitMap: {
				row: 1,
				items: [
					{ startCol: 2, endCol: 17, id: "s1", active: true, action: "switch" as const },
					{ startCol: 18, endCol: 19, id: "s1", active: true, action: "close" as const },
					{ startCol: 21, endCol: 35, id: "s2", active: false, action: "switch" as const },
					{ startCol: 45, endCol: 47, id: "__new__", action: "new" as const },
				],
			},
		};
		// Press on tab 2, jitter 1 col right during press, then release → still switches tab!
		let st = handleMouseEvent(initialMouseDragState(), press(1, 24), d).state;
		st = handleMouseEvent(
			st,
			{ kind: "mouse", button: 32, action: "press", row: 1, col: 25, sequence: "" },
			d,
		).state;
		expect(st.span).toBeNull();
		const tabRes = handleMouseEvent(st, release(1, 25), d);
		expect(tabRes.effects).toContainEqual({ type: "switch-session", id: "s2" });

		// Clicking active tab's × close handle emits close-session-tab.
		st = handleMouseEvent(initialMouseDragState(), press(1, 18), d).state;
		const closeRes = handleMouseEvent(st, release(1, 18), d);
		expect(closeRes.effects).toContainEqual({ type: "close-session-tab", id: "s1" });

		// Middle-click on any tab closes it from the strip.
		const midRes = handleMouseEvent(
			initialMouseDragState(),
			{ kind: "mouse", button: 1, action: "press", row: 1, col: 26, sequence: "" },
			d,
		);
		expect(midRes.effects).toContainEqual({ type: "close-session-tab", id: "s2" });

		// Same-cell jitter on footer wire pill still toggles wire panel.
		const wireCol = plainLines[2]!.indexOf("● wire") + 3;
		st = handleMouseEvent(initialMouseDragState(), press(3, wireCol), d).state;
		st = handleMouseEvent(
			st,
			{ kind: "mouse", button: 32, action: "press", row: 3, col: wireCol + 1, sequence: "" },
			d,
		).state;
		const wireRes = handleMouseEvent(st, release(3, wireCol + 1), d);
		expect(wireRes.effects).toContainEqual({ type: "toggle-wire-panel" });
	});

	test("clicking a wireHitMap session row emits wire-pick-peer and header row closes the panel", () => {
		const wireHitMap = {
			leftCol: 60,
			rightCol: 96,
			closeRow: 1,
			kind: "dock" as const,
			rows: [
				{ row: 3, id: "aa06a46e", hostname: "nakata-host-90269", target: "nakata-host-90269" },
			],
		};
		const d = {
			width: 96,
			plainLines: ["header", "divider", "transcript text", "footer"],
			scrollOffsetRows: 0,
			overlayOpen: false,
			fullTracking: true,
			copyOnSelect: false,
			wireHitMap,
		};
		let st = handleMouseEvent(initialMouseDragState(), press(3, 68), d).state;
		const pickRes = handleMouseEvent(st, release(3, 68), d);
		expect(pickRes.effects).toContainEqual({
			type: "wire-pick-peer",
			id: "aa06a46e",
			hostname: "nakata-host-90269",
			target: "nakata-host-90269",
			fromOverlay: false,
		});

		st = handleMouseEvent(initialMouseDragState(), press(1, 95), d).state;
		const closeRes = handleMouseEvent(st, release(1, 95), d);
		expect(closeRes.effects).toContainEqual({ type: "close-wire-panel" });
	});
});

