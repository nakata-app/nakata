import { describe, expect, test } from "bun:test";
import { colorToAnsi, getTheme, themeNames } from "./shared/theme.ts";
import { renderInput, renderTranscriptRow } from "./view.ts";

describe("Zenith theme", () => {
	test("is registered in themeNames and uses graphite presentation (no container boxes)", () => {
		expect(themeNames()).toContain("zenith");
		const t = getTheme("zenith");
		expect(t.name).toBe("zenith");
		expect(t.presentation).toBe("graphite");
		expect(t.screenBg).toBe("rgb(13,17,23)");
	});

	test("has distinct, readable syntax and tool tokens with valid ANSI truecolor mappings", () => {
		const t = getTheme("zenith");
		expect(t.user).toBe("rgb(240,246,252)");
		expect(t.assistant).toBe("rgb(240,246,252)");
		expect(t.toolOk).toBe("rgb(126,231,135)");
		expect(t.toolError).toBe("rgb(248,81,73)");
		expect(t.toolTarget).toBe("rgb(250,178,131)"); // warm peach accent
		expect(t.syntaxVariable).toBe("rgb(255,166,87)"); // warm orange/peach
		expect(t.syntaxKeyword).toBe("rgb(255,123,114)"); // coral
		expect(t.syntaxFunction).toBe("rgb(210,168,255)"); // lavender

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

	test("renders user prompt without enclosing box cards", () => {
		const t = getTheme("zenith");
		const rows = renderTranscriptRow(
			{
				id: "u1",
				revision: 0,
				status: "complete",
				kind: "user",
				content: "test user prompt message",
			},
			80,
			t,
		);
		const joined = rows.join("\n");
		// Verify there are no card borders (╭, ╰, │)
		expect(joined).not.toContain("╭");
		expect(joined).not.toContain("╰");
		expect(joined).not.toContain("│");
		// Verify content is present
		expect(joined).toContain("test user prompt message");
	});

	test("renders composer in standard 3-row layout without card boundaries", () => {
		const t = getTheme("zenith");
		const rows = renderInput("echo hello", 10, 80, t);
		expect(rows).toHaveLength(3);
		const joined = rows.join("\n");
		// Verify no boxed card frames
		expect(joined).not.toContain("╭─");
		expect(joined).not.toContain("╰─");
		// Contains the input text
		expect(joined).toContain("echo hello");
	});
});
