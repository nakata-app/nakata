import { describe, expect, test } from "bun:test";
import {
	appendWizardPaste,
	handleImageWizardClick,
	handleImageWizardKey,
	promptIndexAt,
	setPromptSelection,
} from "./image-wizard.ts";
import type { ImageWizardView } from "./view.ts";

const wizard = (over: Partial<ImageWizardView> = {}): ImageWizardView => ({
	step: "model",
	model: "nakata-pro",
	mode: "t2i",
	stylist: false,
	sel: 0,
	dropInput: "",
	paths: [],
	prompt: "",
	promptCursor: 0,
	aspect: "3:4",
	resolution: "1K",
	settingsRow: 0,
	saveDefault: false,
	status: "",
	error: "",
	enhancing: false,
	assistErr: "",
	deha: null,
	dehaSel: 0,
	refImages: [],
	...over,
});

const effectsOf = (r: { effects: { type: string }[] }) => r.effects.map((e) => e.type);

describe("image wizard state machine", () => {
	test("model step: number key picks the model and moves to mode", () => {
		const w = wizard({ step: "model" });
		const r = handleImageWizardKey(w, "2", () => []);
		expect(w.model).toBe("nakata");
		expect(w.step).toBe("mode");
		expect(effectsOf(r)).toContain("render");
	});

	test("mode step: 1 selects t2i and moves to prompt", () => {
		const w = wizard({ step: "mode" });
		handleImageWizardKey(w, "1", () => []);
		expect(w.mode).toBe("t2i");
		expect(w.step).toBe("prompt");
	});

	test("mode step: 3 (stylist) is blocked until the route is ready", () => {
		const w = wizard({ step: "mode" });
		handleImageWizardKey(w, "3", () => []);
		expect(w.step).toBe("error");
		expect(w.error).toContain("AI Director");
	});

	test("drop step: enter with no paths goes to error and retries drop", () => {
		const w = wizard({ step: "drop", dropInput: "nonexistent" });
		handleImageWizardKey(w, "\r", () => []);
		expect(w.step).toBe("error");
		expect(w.error).toContain("Path not found");
		expect(w.errorReturn).toBe("drop");
		handleImageWizardKey(w, "x", () => []);
		expect(w.step).toBe("drop");
	});

	test("drop step: ctrl+u clears the drop input", () => {
		const w = wizard({ step: "drop", dropInput: "/tmp/wrong.png" });
		handleImageWizardKey(w, "\x15", () => []);
		expect(w.dropInput).toBe("");
	});

	test("mode step: nakata-pro i2i is blocked up front and returns to mode", () => {
		const w = wizard({ step: "mode", model: "nakata-pro", sel: 1 });
		handleImageWizardKey(w, "2", () => []);
		expect(w.step).toBe("error");
		expect(w.error).toContain("not available yet");
		handleImageWizardKey(w, "x", () => []);
		expect(w.step).toBe("mode");
	});

	test("paste into drop lands as chips so Enter advances", () => {
		const w = wizard({ step: "drop", dropInput: "" });
		expect(appendWizardPaste(w, "/tmp/a.png")).toBe(true);
		expect(w.paths).toEqual(["/tmp/a.png"]);
		expect(w.dropInput).toBe("");
		handleImageWizardKey(w, "\r", () => []);
		expect(w.step).toBe("prompt");
	});

	test("back-to-back pastes stay separate chips", () => {
		const w = wizard({ step: "drop", dropInput: "" });
		appendWizardPaste(w, "/tmp/a.png");
		appendWizardPaste(w, "/tmp/b.png");
		expect(w.paths).toEqual(["/tmp/a.png", "/tmp/b.png"]);
	});

	test("drop chips: arrows select, delete removes the selected chip", () => {
		const w = wizard({ step: "drop", paths: ["/tmp/a.png", "/tmp/b.png"] });
		handleImageWizardKey(w, "\x1b[A", () => []);
		expect(w.dropSel).toBe(1);
		handleImageWizardKey(w, "\x1b[A", () => []);
		expect(w.dropSel).toBe(0);
		handleImageWizardKey(w, "\x1b[3~", () => []);
		expect(w.paths).toEqual(["/tmp/b.png"]);
		expect(w.dropSel).toBe(0);
	});

	test("drop chips: backspace on empty scratch pops the last chip", () => {
		const w = wizard({ step: "drop", paths: ["/tmp/a.png", "/tmp/b.png"] });
		handleImageWizardKey(w, "\x7f", () => []);
		expect(w.paths).toEqual(["/tmp/a.png"]);
	});

	test("drop chips: enter merges typed scratch then advances", () => {
		const w = wizard({ step: "drop", paths: ["/tmp/a.png"], dropInput: "/tmp/b.png" });
		handleImageWizardKey(w, "\r", (raw) => raw.trim().split(/\s+/));
		expect(w.step).toBe("prompt");
		expect(w.paths).toEqual(["/tmp/a.png", "/tmp/b.png"]);
		expect(w.dropInput).toBe("");
	});

	test("drop chips: ctrl+u with empty scratch clears all chips", () => {
		const w = wizard({ step: "drop", paths: ["/tmp/a.png"] });
		handleImageWizardKey(w, "\x15", () => []);
		expect(w.paths).toEqual([]);
	});

	test("paste into prompt inserts at cursor", () => {
		const w = wizard({ step: "prompt", prompt: "ab", promptCursor: 1 });
		expect(appendWizardPaste(w, "X")).toBe(true);
		expect(w.prompt).toBe("aXb");
		expect(w.promptCursor).toBe(2);
	});

	test("paste while wizard open is consumed on non-text steps", () => {
		const w = wizard({ step: "model" });
		expect(appendWizardPaste(w, "/tmp/a.png")).toBe(true);
	});

	test("drop step: enter with paths moves to prompt", () => {
		const w = wizard({ step: "drop", dropInput: "/tmp/a.png" });
		handleImageWizardKey(w, "\r", () => ["/tmp/a.png"]);
		expect(w.step).toBe("prompt");
		expect(w.paths).toEqual(["/tmp/a.png"]);
	});

	test("prompt step: enter with empty prompt stays", () => {
		const w = wizard({ step: "prompt", prompt: "  " });
		handleImageWizardKey(w, "\r", () => []);
		expect(w.step).toBe("prompt");
	});

	test("prompt step: tab requests assist", () => {
		const w = wizard({ step: "prompt", prompt: "bir kedi" });
		const r = handleImageWizardKey(w, "\t", () => []);
		expect(effectsOf(r)).toContain("assist");
	});

	test("prompt step: enter with non-stylist prompt goes to deha or settings", () => {
		const w = wizard({ step: "prompt", prompt: "bir kedi" });
		handleImageWizardKey(w, "\r", () => []);
		expect(["deha", "settings"]).toContain(w.step);
	});

	test("settings step: enter on row 2 requests generate", () => {
		const w = wizard({ step: "settings", settingsRow: 2, prompt: "kedi" });
		const r = handleImageWizardKey(w, "\r", () => []);
		expect(effectsOf(r)).toContain("generate");
	});

	test("settings step: d toggles saveDefault", () => {
		const w = wizard({ step: "settings", saveDefault: false });
		handleImageWizardKey(w, "d", () => []);
		expect(w.saveDefault).toBe(true);
	});

	test("esc walks back through steps and closes at the root", () => {
		const w = wizard({ step: "model" });
		handleImageWizardKey(w, "\x1b", () => []);
		expect(w.step).toBe("model");
		const r = handleImageWizardKey(w, "\x1b", () => []);
		expect(effectsOf(r)).toContain("close");
	});

	test("error step: esc closes, any other key retries settings", () => {
		const w = wizard({ step: "error", error: "boom" });
		const r = handleImageWizardKey(w, "\x1b", () => []);
		expect(effectsOf(r)).toContain("close");
		const w2 = wizard({ step: "error", error: "boom" });
		handleImageWizardKey(w2, "x", () => []);
		expect(w2.step).toBe("settings");
		expect(w2.error).toBe("");
	});

	test("running step ignores all keys", () => {
		const w = wizard({ step: "running" });
		const r = handleImageWizardKey(w, "\r", () => []);
		expect(effectsOf(r)).toEqual([]);
	});

	test("prompt typing inserts at the cursor with the 64k cap", () => {
		const w = wizard({ step: "prompt", prompt: "ab", promptCursor: 1 });
		handleImageWizardKey(w, "X", () => []);
		expect(w.prompt).toBe("aXb");
		expect(w.promptCursor).toBe(2);
	});

	test("prompt arrows and backspace move/delete whole graphemes", () => {
		const family = "👨‍👩‍👧‍👦";
		const w = wizard({ step: "prompt", prompt: `a${family}b`, promptCursor: 1 + family.length });
		handleImageWizardKey(w, "\x1b[D", () => []);
		expect(w.promptCursor).toBe(1);
		handleImageWizardKey(w, "\x1b[C", () => []);
		expect(w.promptCursor).toBe(1 + family.length);
		handleImageWizardKey(w, "\x7f", () => []);
		expect(w.prompt).toBe("ab");
		expect(w.promptCursor).toBe(1);
	});

	test("prompt and dropped-path caps never split a grapheme", () => {
		const promptState = wizard({ step: "prompt", prompt: "x".repeat(63_999), promptCursor: 63_999 });
		handleImageWizardKey(promptState, "😀tail", () => []);
		expect(promptState.prompt).toBe("x".repeat(63_999));
		const dropState = wizard({ step: "drop", dropInput: "x".repeat(15_999) });
		handleImageWizardKey(dropState, "😀tail", () => []);
		expect(dropState.dropInput).toBe("x".repeat(15_999));
	});

	test("prompt click places the cursor at the clicked character", () => {
		const w = wizard({ step: "prompt", prompt: "0123456789", promptCursor: 10 });
		expect(handleImageWizardClick(w, { terminalWidth: 80, row: 6, col: 8 })).toBe(true);
		expect(w.promptCursor).toBe(3);
	});

	test("prompt click never lands inside a non-BMP grapheme", () => {
		const w = wizard({ step: "prompt", prompt: "a😀b", promptCursor: 0 });
		expect(handleImageWizardClick(w, { terminalWidth: 80, row: 6, col: 7 })).toBe(true);
		expect([1, 3]).toContain(w.promptCursor);
	});

	test("prompt click maps wrapped rows and ignores other wizard rows", () => {
		const w = wizard({ step: "prompt", prompt: "0123456789012345678901234567890123456789", promptCursor: 0 });
		expect(handleImageWizardClick(w, { terminalWidth: 50, row: 7, col: 6 })).toBe(true);
		expect(w.promptCursor).toBe(39);
		expect(handleImageWizardClick(w, { terminalWidth: 50, row: 5, col: 6 })).toBe(false);
		expect(w.promptCursor).toBe(39);
	});

	test("promptIndexAt matches click mapping and rejects other steps", () => {
		const w = wizard({ step: "prompt", prompt: "0123456789", promptCursor: 0 });
		expect(promptIndexAt(w, 80, 6, 8)).toBe(3);
		expect(promptIndexAt(w, 80, 5, 8)).toBeNull();
		const m = wizard({ step: "model" });
		expect(promptIndexAt(m, 80, 6, 8)).toBeNull();
	});

	test("setPromptSelection normalizes order and clears on equality", () => {
		const w = wizard({ step: "prompt", prompt: "abcdef", promptCursor: 0 });
		setPromptSelection(w, 4, 1);
		expect(w.promptSel).toEqual([1, 4]);
		expect(w.promptCursor).toBe(1);
		setPromptSelection(w, 2, 2);
		expect(w.promptSel).toBeNull();
	});

	test("prompt selection: backspace deletes the span", () => {
		const w = wizard({ step: "prompt", prompt: "abcdef", promptCursor: 4, promptSel: [1, 4] });
		handleImageWizardKey(w, "\x7f", () => []);
		expect(w.prompt).toBe("aef");
		expect(w.promptCursor).toBe(1);
		expect(w.promptSel).toBeNull();
	});

	test("prompt selection: typing replaces the span", () => {
		const w = wizard({ step: "prompt", prompt: "abcdef", promptCursor: 4, promptSel: [1, 4] });
		handleImageWizardKey(w, "X", () => []);
		expect(w.prompt).toBe("aXef");
		expect(w.promptCursor).toBe(2);
		expect(w.promptSel).toBeNull();
	});

	test("prompt selection: arrows collapse to the edge", () => {
		const l = wizard({ step: "prompt", prompt: "abcdef", promptCursor: 4, promptSel: [1, 4] });
		handleImageWizardKey(l, "\x1b[D", () => []);
		expect(l.promptCursor).toBe(1);
		expect(l.promptSel).toBeNull();
		const r = wizard({ step: "prompt", prompt: "abcdef", promptCursor: 1, promptSel: [1, 4] });
		handleImageWizardKey(r, "\x1b[C", () => []);
		expect(r.promptCursor).toBe(4);
		expect(r.promptSel).toBeNull();
	});
});
