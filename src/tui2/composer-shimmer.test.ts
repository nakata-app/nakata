import { expect, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { ansiVisibleWidth } from "./markdown.ts";
import { getTheme } from "./shared/theme.ts";
import { renderInput, renderView } from "./view.ts";

const theme = getTheme("graphite");
const dots = /[⠁⠂⠄⠈⠐⠠⡀⢀]/u;

test("ultrathink shimmer spans the composer without covering input or cursor", () => {
	const frames = [0, 600, 1200, 2400].map(time => renderInput("ultrathink", 5, 72, theme, [], "default", null, time, true));
	for (const frame of frames) {
		expect(frame).toHaveLength(3);
		expect(frame.map(stripVTControlCharacters)[1]).toStartWith("ultra█think");
		for (const line of frame) {
			expect(ansiVisibleWidth(line)).toBe(72);
			expect(line).not.toMatch(/[✦✧✮✯★]/u);
		}
	}
	for (let row = 0; row < 3; row++) {
		expect(frames.some(frame => dots.test(stripVTControlCharacters(frame[row]!)))).toBe(true);
	}
	const positions = frames.map(frame => frame.join("\n"));
	expect(new Set(positions).size).toBeGreaterThan(1);
	expect(frames[0]).toEqual(renderInput("ultrathink", 5, 72, theme, [], "default", null, 0, true));
});

test("welcome dust stays behind content and disappears with the welcome surface", () => {
	const state = {
		rows: [], hiddenRows: 0, input: "", cursor: 0, busy: false,
		modelName: "fixture", cwd: "/tmp", recentSessions: [], menu: null,
	};
	const frames = [0, 1200, 3000].map(animationTimeMs => renderView({ ...state, animationTimeMs }, { width: 100, height: 40, theme }));
	for (const frame of frames) {
		expect(frame).toHaveLength(40);
		const plain = frame.map(stripVTControlCharacters).join("\n");
		expect(plain).toContain("Type a message to start");
		expect(plain).toContain("Ask Nakata…");
		expect(plain).toMatch(dots);
		expect(frame.every(line => ansiVisibleWidth(line) <= 100)).toBe(true);
	}
	expect(frames[0]).not.toEqual(frames[1]);
	const hidden = renderView({ ...state, recentSessions: undefined }, { width: 100, height: 40, theme });
	expect(hidden.join("\n")).not.toMatch(dots);
});

test("ordinary input remains static and narrow ultrathink input stays inside its width", () => {
	expect(renderInput("hello", 2, 30, theme, [], "default", null, 0)).toEqual(renderInput("hello", 2, 30, theme, [], "default", null, 2400));
	for (const line of renderInput("abcdef", 3, 4, theme, [], "default", null, 1200, true)) {
		expect(ansiVisibleWidth(line)).toBeLessThanOrEqual(4);
	}
});

test("a three-row terminal keeps input and cursor while ultrathink animates", () => {
	const frame = renderView({ rows: [], hiddenRows: 0, input: "hello", cursor: 5, busy: false, modelName: "fixture", cwd: "/tmp", isUltra: true, animationTimeMs: 1200 }, { width: 72, height: 3, theme });
	expect(frame).toHaveLength(3);
	expect(frame.map(stripVTControlCharacters).join("\n")).toContain("hello█");
});
