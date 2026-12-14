import { describe, expect, test } from "bun:test";
import { getTheme, themeNames } from "./shared/theme.ts";

describe("terminal (terminal-native)", () => {
	test("is a separate theme with ANSI-native accents and leaves aurora untouched", () => {
		const terminal = getTheme("terminal");
		const aurora = getTheme("aurora");
		expect(themeNames()).toContain("terminal");
		// Terminal-native accents: neutral default foreground, dim metadata.
		expect(terminal.assistant).toBe("ansi:default");
		expect(terminal.thinking).toBe("ansi:dim");
		expect(terminal.toolRunning).toBe("ansi:cyan");
		expect(terminal.toolTarget).toBe("ansi:cyan");
		expect(terminal.markdown.quote).toBe("ansi:dim");
		// Aurora keeps its pastel identity.
		expect(aurora.assistant).toBe("rgb(118,230,208)");
		expect(aurora.toolRunning).toBe("rgb(122,222,190)");
		expect(aurora.toolTarget).toBe("rgb(130,216,196)");
	});

	test("legacy alias preference still resolves to aurora", () => {
		expect(getTheme("codex").name).toBe("aurora");
	});
});
