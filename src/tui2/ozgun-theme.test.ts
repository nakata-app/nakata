import { describe, expect, test } from "bun:test";
import { colorToAnsi, getTheme, themeNames } from "./shared/theme.ts";
import { renderInput, renderTranscriptRow } from "./view.ts";

describe("Ozgun theme (Nakata authentic flagship design)", () => {
	test("is registered in themeNames and uses graphite presentation", () => {
		expect(themeNames()).toContain("ozgun");
		const t = getTheme("ozgun");
		expect(t.name).toBe("ozgun");
		expect(t.presentation).toBe("graphite");
		expect(t.screenBg).toBe("rgb(14,16,21)");
	});

	test("has distinct, readable syntax and tool tokens with valid ANSI truecolor mappings", () => {
		const t = getTheme("ozgun");
		expect(t.header).toBe("rgb(226,168,74)"); // warm amber/gold
		expect(t.user).toBe("rgb(245,247,250)");
		expect(t.toolRunning).toBe("rgb(56,189,248)"); // cobalt cyan
		expect(t.toolOk).toBe("rgb(52,211,153)"); // emerald
		expect(t.toolError).toBe("rgb(248,113,113)"); // ruby
		expect(t.toolTarget).toBe("rgb(45,212,191)"); // aquamarine
		expect(t.syntaxKeyword).toBe("rgb(192,132,252)"); // lavender
		expect(t.syntaxFunction).toBe("rgb(251,191,36)"); // amber gold
		expect(t.syntaxString).toBe("rgb(167,243,208)"); // leaf green
		expect(t.syntaxNumber).toBe("rgb(251,146,60)"); // coral
		expect(t.syntaxType).toBe("rgb(125,211,252)"); // sky blue

		for (const color of [
			t.header,
			t.user,
			t.toolRunning,
			t.toolOk,
			t.toolError,
			t.syntaxKeyword,
			t.syntaxFunction,
			t.syntaxVariable,
			t.markdown.heading,
		]) {
			expect(colorToAnsi(color!)).toMatch(/^\x1b\[38;2;/);
		}
	});

	test("renders user prompt with clean horizontal turn boundary and without enclosing box cards", () => {
		const t = getTheme("ozgun");
		const rows = renderTranscriptRow(
			{
				id: "u1",
				revision: 0,
				status: "complete",
				kind: "user",
				content: "authentic user prompt",
			},
			80,
			t,
		);
		const joined = rows.join("\n");
		expect(joined).not.toContain("╭");
		expect(joined).not.toContain("╰");
		expect(joined).toContain("authentic user prompt");
	});

	test("renders composer in standard 3-row layout without card boundaries", () => {
		const t = getTheme("ozgun");
		const rows = renderInput("echo authentic", 14, 80, t);
		expect(rows).toHaveLength(3);
		const joined = rows.join("\n");
		expect(joined).not.toContain("╭─");
		expect(joined).not.toContain("╰─");
		expect(joined).toContain("echo authentic");
	});
});
