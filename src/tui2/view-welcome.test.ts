import { afterEach, describe, expect, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { PILOT_HEIGHT } from "./shared/pilot.ts";
import { getTheme } from "./shared/theme.ts";
import { LOGO_LINES, renderWelcomeScreen } from "./view-welcome.ts";

const KITTY_SHOULDERS = "▟█████▙"; // the compact kitty layout's shoulder row
const text = (lines: string[]) => lines.map(stripVTControlCharacters).join("\n");
const graphite = getTheme("graphite");
const sessions = [{ seq: 1, title: "first", updatedAt: 0 }] as never;
const saved = process.env.SVELKA_WELCOME_HERO;
afterEach(() => {
	if (saved === undefined) delete process.env.SVELKA_WELCOME_HERO;
	else process.env.SVELKA_WELCOME_HERO = saved;
});

describe("welcome hero layout", () => {
	test("wide and tall terminals get the side-by-side hero (no kitty)", () => {
		const lines = renderWelcomeScreen(undefined, 100, graphite, "glm-5.3", "/tmp/x", undefined, 0, 40);
		const plain = text(lines);
		expect(plain).toContain(LOGO_LINES[0]!);
		expect(plain).toContain("nakata glm-5.3 · /tmp/x");
		expect(plain).toContain("Type a message to start");
		expect(plain).not.toContain(KITTY_SHOULDERS);
		// Hero rows + spacer + permission hint, no recent sessions.
		expect(lines).toHaveLength(PILOT_HEIGHT + 2);
	});

	test("the text column sits to the right of the figure on the same rows", () => {
		const lines = renderWelcomeScreen(undefined, 100, graphite, "m", "/tmp", undefined, 0, 40).map(stripVTControlCharacters);
		const row = lines.findIndex((l) => l.includes(LOGO_LINES[0]!));
		expect(row).toBeGreaterThan(0);
		expect(lines[row]!.indexOf(LOGO_LINES[0]!)).toBeGreaterThan(30); // after the 30-cell figure
	});

	test("narrow terminals get the compact text layout without the kitty", () => {
		const plain = text(renderWelcomeScreen(undefined, 79, graphite, "m", "/tmp", undefined, 0, 40));
		expect(plain).toContain(LOGO_LINES[0]!);
		expect(plain).toContain("nakata m · /tmp");
		expect(plain).not.toContain(KITTY_SHOULDERS);
	});

	test("short terminals fall back to the compact layout instead of clipping the hero", () => {
		const lines = renderWelcomeScreen(undefined, 100, graphite, "m", "/tmp", undefined, 0, PILOT_HEIGHT);
		expect(lines.length).toBeLessThan(PILOT_HEIGHT); // compact layout, not the 18-row hero
		expect(text(lines)).not.toContain(KITTY_SHOULDERS);
	});

	test("recent-session cards raise the height the hero needs", () => {
		const tight = renderWelcomeScreen(sessions, 100, graphite, "m", "/tmp", undefined, 0, PILOT_HEIGHT + 3);
		const roomy = renderWelcomeScreen(sessions, 100, graphite, "m", "/tmp", undefined, 0, 40);
		expect(roomy.length).toBeGreaterThan(tight.length + 3); // roomy = hero + cards
		expect(text(roomy)).toContain("Recent sessions");
		expect(text(tight)).toContain("Recent sessions");
	});

	test("SVELKA_WELCOME_HERO=0 opts out of the hero", () => {
		process.env.SVELKA_WELCOME_HERO = "0";
		const lines = renderWelcomeScreen(undefined, 100, graphite, "m", "/tmp", undefined, 0, 40);
		expect(lines.length).toBeLessThan(PILOT_HEIGHT);
	});

	test("aurora gets the hero on a wide, tall terminal", () => {
		const lines = renderWelcomeScreen(undefined, 100, getTheme("aurora"), "m", "/tmp", undefined, 0, 40);
		expect(lines).toHaveLength(PILOT_HEIGHT + 2);
	});

	test("the kitty is kept but inactive: SVELKA_MASCOT=cat brings it back in the compact layout", () => {
		const prev = process.env.SVELKA_MASCOT;
		process.env.SVELKA_MASCOT = "cat";
		try {
			expect(text(renderWelcomeScreen(undefined, 79, graphite, "m", "/tmp", undefined, 0, 40))).toContain(KITTY_SHOULDERS);
			// ... while a wide, tall terminal still shows the hero, not the kitty.
			expect(text(renderWelcomeScreen(undefined, 100, graphite, "m", "/tmp", undefined, 0, 40))).not.toContain(KITTY_SHOULDERS);
		} finally {
			if (prev === undefined) delete process.env.SVELKA_MASCOT;
			else process.env.SVELKA_MASCOT = prev;
		}
	});

	test("long status text is clipped with an ellipsis instead of mid-word", () => {
		const plain = text(renderWelcomeScreen(undefined, 90, graphite, "model", "/very/long/".repeat(20), undefined, 0, 40));
		expect(plain).toContain("…");
		const row = plain.split("\n").find((l) => l.includes("nakata model"))!;
		expect(row.length).toBeLessThanOrEqual(90);
	});

	test("the hero animates with the clock", () => {
		const a = renderWelcomeScreen(undefined, 100, graphite, "m", "/tmp", undefined, 0, 40).join("\n");
		const b = renderWelcomeScreen(undefined, 100, graphite, "m", "/tmp", undefined, 1300, 40).join("\n");
		expect(a).not.toBe(b);
	});

	test("an 80-column terminal shows the hero without a starfield or overflow", () => {
		const lines = renderWelcomeScreen(undefined, 80, graphite, "m", "/tmp", undefined, 0, 40)
			.map((l) => stripVTControlCharacters(l));
		expect(lines.join("\n")).not.toMatch(/[\u2234\u2059\u22C6\u02DA]/);
		expect(lines.join("\n")).toContain("nakata m \u00b7 /tmp");
		for (const line of lines) expect(line.length).toBeLessThanOrEqual(80);
	});
});
