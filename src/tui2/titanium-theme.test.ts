import { describe, expect, test } from "bun:test";
import { colorToAnsi, getTheme, themeNames } from "./shared/theme.ts";
import { renderInput, renderTranscriptRow } from "./view.ts";

describe("Titanium Monolith theme (Nakata authentic engineering flagship)", () => {
	test("is registered in themeNames and uses graphite presentation", () => {
		expect(themeNames()).toContain("titanium");
		expect(themeNames()).toContain("monolith");
		const t = getTheme("titanium");
		expect(t.name).toBe("titanium");
		expect(t.presentation).toBe("graphite");
		expect(t.screenBg).toBe("rgb(12,13,16)");
	});

	test("has distinct, readable titanium tokens with valid ANSI truecolor mappings", () => {
		const t = getTheme("titanium");
		expect(t.header).toBe("rgb(226,232,240)"); // polished titanium silver
		expect(t.user).toBe("rgb(248,250,252)"); // pearl white
		expect(t.toolRunning).toBe("rgb(255,255,255)"); // ice white pulse
		expect(t.toolOk).toBe("rgb(52,211,153)"); // surgical emerald
		expect(t.toolError).toBe("rgb(248,113,113)"); // coral red
		expect(t.toolTarget).toBe("rgb(226,232,240)");
		expect(t.syntaxKeyword).toBe("rgb(192,132,252)"); // soft lilac
		expect(t.syntaxFunction).toBe("rgb(248,250,252)"); // bright white
		expect(t.syntaxString).toBe("rgb(167,243,208)"); // pale mint
		expect(t.syntaxType).toBe("rgb(147,197,253)"); // ice blue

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

	test("renders user prompt with clean horizontal turn boundary without enclosing box cards", () => {
		const t = getTheme("titanium");
		const rows = renderTranscriptRow(
			{
				id: "u1",
				revision: 0,
				status: "complete",
				kind: "user",
				content: "titanium monolith prompt",
			},
			80,
			t,
		);
		const joined = rows.join("\n");
		expect(joined).not.toContain("╭");
		expect(joined).not.toContain("╰");
		expect(joined).toContain("titanium monolith prompt");
	});

	test("renders composer in standard 3-row layout without card boundaries", () => {
		const t = getTheme("titanium");
		const rows = renderInput("echo titanium", 13, 80, t);
		expect(rows).toHaveLength(3);
		const joined = rows.join("\n");
		expect(joined).not.toContain("╭─");
		expect(joined).not.toContain("╰─");
		expect(joined).toContain("echo titanium");
	});
});
