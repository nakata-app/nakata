import { expect, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { MASCOT_COLOR } from "./shared/kitty.ts";
import { colorToAnsi, getTheme } from "./shared/theme.ts";
import { renderView, type ViewState } from "./view.ts";

/** Runs a test with the kitty mascot switched on (it is inactive by default). */
function catTest(name: string, fn: () => void): void {
	test(name, () => {
		const prev = process.env.SVELKA_MASCOT;
		process.env.SVELKA_MASCOT = "cat";
		try {
			fn();
		} finally {
			if (prev === undefined) delete process.env.SVELKA_MASCOT;
			else process.env.SVELKA_MASCOT = prev;
		}
	});
}

const base: ViewState = { rows: [], hiddenRows: 0, input: "", cursor: 0, busy: false, modelName: "fixture", cwd: "/tmp" };

catTest("Aurora welcome contains the small companion without the Eva or moon image", () => {
	const frame = renderView({ ...base, recentSessions: [], menu: null }, { width: 79, height: 40, theme: getTheme("aurora") });
	const text = frame.map(stripVTControlCharacters).join("\n");
	expect(text).not.toMatch(/NERV|MAGI|TOKYO|WARNING/);
	expect(text).toContain("▟█████▙");
	// The sprite is the only non-neutral RGB foreground in the text-only welcome.
	const colors = new Set(frame.join("\n").match(/\x1b\[38;2;\d+;\d+;\d+m/g));
	expect(colors.has(colorToAnsi(MASCOT_COLOR))).toBe(true);
	expect(frame.filter(line => /[▄▀█▐]/.test(stripVTControlCharacters(line))).length).toBeLessThan(10);
});

catTest("idle animation visibility follows actual space and modal state", () => {
	const rows: ViewState["rows"] = [{ id: "user", kind: "user", status: "complete", revision: 0, content: "hello" }];
	for (const [height, busy, expected] of [[40, false, true], [40, true, false], [8, false, false]] as const) {
		let visible: boolean | undefined;
		renderView({ ...base, rows, busy }, { width: 80, height, theme: getTheme("aurora"), onIdleAnimation: value => { visible = value; } });
		expect(visible).toBe(expected);
	}
	let visible: boolean | undefined;
	renderView({ ...base, rows, themePicker: { names: ["aurora"], current: "aurora", selected: 0 } }, { width: 80, height: 40, theme: getTheme("aurora"), onIdleAnimation: value => { visible = value; } });
	expect(visible).toBe(false);
});

catTest("mascot changes pose without shifting the input or transcript", () => {
	const state = { ...base, rows: [{ id: "user", kind: "user" as const, status: "complete" as const, revision: 0, content: "hello" }], input: "draft", cursor: 5 };
	const frames = [0, 600, 50000].map(animationTimeMs => renderView({ ...state, animationTimeMs }, { width: 80, height: 40, theme: getTheme("aurora") }).map(stripVTControlCharacters));
	expect(frames[0]).not.toEqual(frames[1]);
	expect(new Set(frames.map(lines => lines.findIndex(line => line.includes("draft█")))).size).toBe(1);
	expect(new Set(frames.map(lines => lines.findIndex(line => line.includes("hello")))).size).toBe(1);
});
