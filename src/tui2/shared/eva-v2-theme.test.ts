import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { colorToAnsi, getTheme, loadThemeName, saveThemeName, themeNames } from "./theme.ts";

/** WCAG 2.x relative luminance for an rgb() colour. */
function luminance(color: string): number {
	const m = color.match(/^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/);
	if (!m) throw new Error(`not an rgb colour: ${color}`);
	const channel = (raw: string) => {
		const s = Number(raw) / 255;
		return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
	};
	return 0.2126 * channel(m[1]!) + 0.7152 * channel(m[2]!) + 0.0722 * channel(m[3]!);
}

function contrast(fg: string, bg: string): number {
	const a = luminance(fg);
	const b = luminance(bg);
	return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

describe("eva-v2 theme", () => {
	test("is selectable, persisted and keeps the NERV HUD layout profile", () => {
		expect(themeNames()).toContain("eva-v2");
		expect(getTheme("eva-v2").name).toBe("eva-v2");
		// Same presentation as v1: square borders, hazard stripe, Rei welcome.
		expect(getTheme("eva-v2").presentation).toBe("eva");
		// Default is untouched by the new theme.
		expect(getTheme(undefined).name).toBe("ledger");

		const home = mkdtempSync(join(tmpdir(), "eva-v2-theme-"));
		expect(saveThemeName("eva-v2", home)).toBe(true);
		expect(readFileSync(join(home, ".nakata", "theme"), "utf8").trim()).toBe("eva-v2");
		expect(loadThemeName(home)).toBe("eva-v2");
	});

	test("every readable text role clears WCAG AA (4.5:1) on the v2 screen ground", () => {
		const t = getTheme("eva-v2");
		const bg = t.screenBg!;
		expect(bg).toBe("rgb(8,7,9)");
		const roles: Array<[string, string | undefined]> = [
			["header", t.header],
			["user", t.user],
			["assistant", t.assistant],
			["thinking", t.thinking],
			["system", t.system],
			["toolName", t.toolName],
			["toolTitle", t.toolTitle],
			["toolTarget", t.toolTarget],
			["toolMeta", t.toolMeta],
			["toolDiffContext", t.toolDiffContext],
			["toolDiffAdded", t.toolDiffAdded],
			["toolDiffRemoved", t.toolDiffRemoved],
			["toolOk", t.toolOk],
			["toolError", t.toolError],
			["question", t.question],
			["permission", t.permission],
			["syntaxComment", t.syntaxComment],
			["syntaxPunctuation", t.syntaxPunctuation],
			["md.heading", t.markdown.heading],
			["md.inlineCode", t.markdown.inlineCode],
			["md.quote", t.markdown.quote],
			["md.code", t.markdown.code],
			["md.link", t.markdown.link],
		];
		const failures: string[] = [];
		for (const [role, color] of roles) {
			expect(color).toBeDefined();
			const ratio = contrast(color!, bg);
			if (ratio < 4.5) failures.push(`${role} ${color} ${ratio.toFixed(2)}:1`);
		}
		expect(failures).toEqual([]);
		// Borders/frames are non-text UI: WCAG AA asks 3:1, not 4.5:1.
		expect(contrast(t.markdown.border, bg)).toBeGreaterThanOrEqual(3);
	});

	test("conversation sides are visibly separated, unlike v1's near-identical bands", () => {
		const v2 = getTheme("eva-v2");
		const v1 = getTheme("eva");
		const v2Separation = contrast(v2.userBg, v2.assistantBg!);
		const v1Separation = contrast(v1.userBg, v1.assistantBg!);
		expect(v2Separation).toBeGreaterThan(1.2);
		expect(v2Separation).toBeGreaterThan(v1Separation);
	});

	test("every text colour is a truecolor ANSI value the renderer can paint", () => {
		const t = getTheme("eva-v2");
		for (const c of [
			t.header,
			t.user,
			t.assistant,
			t.system,
			t.toolOk,
			t.toolError,
			t.question,
			t.markdown.heading,
			t.markdown.code,
		]) {
			expect(colorToAnsi(c!)).toMatch(/^\x1b\[(38;2;|39m|2m)/);
		}
	});

	test("eva v1 is unchanged — the v2 work is strictly additive", () => {
		const v1 = getTheme("eva");
		expect(v1.name).toBe("eva");
		expect(v1.presentation).toBe("eva");
		expect(v1.screenBg).toBe("rgb(0,0,0)");
		expect(v1.toolMeta).toBe("rgb(160,100,20)");
		expect(v1.toolDiffContext).toBe("rgb(90,60,25)");
		expect(v1.toolError).toBe("rgb(255,40,40)");
		expect(v1.userBg).toBe("rgb(28,28,28)");
		expect(v1.assistantBg).toBe("rgb(18,18,18)");
		expect(v1.markdown.border).toBe("rgb(50,50,50)");
	});
});
