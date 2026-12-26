import { describe, expect, test } from "bun:test";
import { INITIAL_STATE, parseMultipleKeypresses } from "./parse-keypress.ts";

describe("parseMultipleKeypresses / CR splitting", () => {
	test("\\r glued to printable text becomes insert + return keys", () => {
		const [keys] = parseMultipleKeypresses(INITIAL_STATE, "/effort\r");
		expect(keys.length).toBe(2);
		expect(keys[0]).toMatchObject({ kind: "key", name: "", sequence: "/effort" });
		expect(keys[1]).toMatchObject({ kind: "key", name: "return", sequence: "\r" });
	});

	test("\\r\\n glued to printable text: insert + return + enter", () => {
		const [keys] = parseMultipleKeypresses(INITIAL_STATE, "/effort\r\n");
		expect(keys.length).toBe(3);
		expect(keys.map((k) => k.kind)).toEqual(["key", "key", "key"]);
		expect(keys[2]).toMatchObject({ kind: "key", name: "enter", sequence: "\n" });
	});

	test("plain slash command with no trailing CR is a single insert", () => {
		const [keys] = parseMultipleKeypresses(INITIAL_STATE, "/effort");
		expect(keys.length).toBe(1);
		expect(keys[0]).toMatchObject({ kind: "key", sequence: "/effort" });
	});

	test("backspace stays split out from preceding printable run", () => {
		const [keys] = parseMultipleKeypresses(INITIAL_STATE, "ab\x7f");
		expect(keys.map((k) => k.sequence)).toEqual(["ab", "\x7f"]);
	});
	test("bare ESC flushes as escape after the tokenizer timeout boundary", () => {
		const [, pending] = parseMultipleKeypresses(INITIAL_STATE, "\x1b");
		const [keys] = parseMultipleKeypresses(pending, null);
		expect(keys).toHaveLength(1);
		expect(keys[0]).toMatchObject({ kind: "key", name: "escape", sequence: "\x1b" });
	});
});

describe("Alt/meta keys", () => {
	test("Alt+P is emitted as one meta key, not a printable escape plus p", () => {
		const [keys] = parseMultipleKeypresses(INITIAL_STATE, "\x1bp");
		expect(keys).toHaveLength(1);
		expect(keys[0]).toMatchObject({ kind: "key", meta: true, name: "", sequence: "\x1bp" });
	});
});

describe("X10 mouse (Termius legacy encoding)", () => {
	// X10: ESC [ M <Cb+32> <Cx+32> <Cy+32>. Button 0 = left press.
	const x10 = (button: number, col: number, row: number): string =>
		`\x1b[M${String.fromCharCode(button + 32)}${String.fromCharCode(col + 32)}${String.fromCharCode(row + 32)}`;

	test("left click becomes a ParsedMouse press with coordinates", () => {
		const [keys] = parseMultipleKeypresses(INITIAL_STATE, x10(0, 5, 3));
		expect(keys).toHaveLength(1);
		expect(keys[0]).toMatchObject({
			kind: "mouse",
			button: 0,
			action: "press",
			col: 5,
			row: 3,
		});
	});

	test("drag (bit 5) becomes a ParsedMouse press", () => {
		const [keys] = parseMultipleKeypresses(INITIAL_STATE, x10(32, 5, 3));
		expect(keys[0]).toMatchObject({ kind: "mouse", action: "press" });
	});

	test("wheel codes (64/65) become x10 releases for drag disambiguation", () => {
		// X10 wheel-up = 64 (0x40), wheel-down = 65 (0x41). Both share the
		// release bit; the entry layer disambiguates by drag state.
		const [up] = parseMultipleKeypresses(INITIAL_STATE, x10(64, 5, 3));
		expect(up[0]).toMatchObject({ kind: "mouse", action: "release", x10: true });
		const [down] = parseMultipleKeypresses(INITIAL_STATE, x10(65, 5, 3));
		expect(down[0]).toMatchObject({ kind: "mouse", action: "release", x10: true });
	});

	test("standard VT200/X10 button release (button 3) parses as release", () => {
		const [rel] = parseMultipleKeypresses(INITIAL_STATE, x10(3, 12, 8));
		expect(rel[0]).toMatchObject({ kind: "mouse", button: 3, action: "release", col: 12, row: 8, x10: true });
		const [shiftRel] = parseMultipleKeypresses(INITIAL_STATE, x10(7, 12, 8));
		expect(shiftRel[0]).toMatchObject({ kind: "mouse", button: 7, action: "release", x10: true });
	});
});

describe("SGR horizontal wheel (button 66/67)", () => {
	test("ESC[<66;col;rowM parses as wheelright, never as composer text", () => {
		const [keys] = parseMultipleKeypresses(
			INITIAL_STATE,
			"\x1b[<66;21;48M\x1b[<67;22;49M",
		);
		expect(keys).toHaveLength(2);
		expect(keys[0]).toMatchObject({ kind: "key", name: "wheelright" });
		expect(keys[1]).toMatchObject({ kind: "key", name: "wheelleft" });
	});

	test("modified horizontal wheel (shift/meta/ctrl bits) still routes as wheel", () => {
		const [keys] = parseMultipleKeypresses(INITIAL_STATE, "\x1b[<70;21;48M");
		expect(keys).toHaveLength(1);
		expect(keys[0]).toMatchObject({ kind: "key", name: "wheelright" });
	});
});
