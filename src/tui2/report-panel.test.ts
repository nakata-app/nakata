import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import stripAnsi from "strip-ansi";
import type { ParsedKey, ParsedMouse } from "../termio/parse-keypress.ts";
import { ansiVisibleWidth } from "./markdown.ts";
import { createReportPanel, previewPath } from "./report-panel.ts";
import { getTheme } from "./shared/theme.ts";
import type { ViewState } from "./view-state.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const fn of cleanups.splice(0)) fn(); });
function setup() {
	const dir = mkdtempSync(join(tmpdir(), "nakata-report-"));
	const notes: string[] = [];
	const panel = createReportPanel(() => dir, () => {}, s => notes.push(s));
	cleanups.push(() => { panel.dispose(); rmSync(dir, { recursive: true, force: true }); });
	const write = (file: string, text: string) => { writeFileSync(join(dir, file), text); return file; };
	const theme = getTheme("eva");
	const draw = (width = 130, id = "a", overlay = false) => {
		const rows = panel.draw({} as ViewState, { width, height: 16, theme }, (_, v) => ["CHAT " + v.width], overlay, id);
		expect(rows.every(row => ansiVisibleWidth(row) <= width)).toBe(true);
		return stripAnsi(rows.join("\n"));
	};
	const key = (name: string) => panel.key({ name } as ParsedKey);
	return { panel, dir, draw, key, write, notes };
}

test("chart, focus, narrow screen, overlay, source and session switch", async () => {
	const t = setup();
	await t.panel.show(t.write("veri.md", "# Rapor\n\n| Grup | İlk | Son |\n|---|---|---|\n| A | 1 | 79 |\n| B | 2 | 96 |"));
	expect(t.draw()).toContain("CHAT 71");
	expect(t.key("g")).toBe(false);
	t.key("f6");
	t.key("g");
	expect(t.draw()).toContain("█");
	t.key("left");
	expect(t.draw()).toContain("İlk");
	t.key("s");
	expect(t.draw()).toContain("|---|");
	t.key("f");
	expect(t.draw()).not.toContain("CHAT");
	t.key("f6");
	expect(t.draw(72)).toContain("CHAT 72");
	t.key("f6");
	expect(t.draw(72)).toContain("veri.md");
	expect(t.draw(130, "a", true)).toBe("CHAT 130");
	expect(t.draw(130, "b")).toBe("CHAT 130");
});

test("live refresh, scrolling, tabs and close", async () => {
	const t = setup();
	await t.panel.show(t.write("a.txt", "one\n".repeat(24) + "end-of-file"));
	expect(t.draw()).not.toContain("end-of-file");
	t.key("f6");
	t.key("end");
	expect(t.draw()).toContain("end-of-file");
	t.write("a.txt", "changed 雪 🌊");
	await t.panel.update();
	expect(t.draw()).toContain("changed");
	await t.panel.show(t.write("b.html", "<h1>Title</h1><script>DO_NOT_RENDER</script>"));
	expect(t.draw()).not.toContain("DO_NOT_RENDER");
	t.key("f6");
	t.key("tab");
	expect(t.draw()).toContain("a.txt");
	t.key("escape");
	expect(t.draw()).toContain("b.html");
	t.key("escape");
	expect(t.draw()).toBe("CHAT 130");
});

test("local Markdown link click, file URL and workspace boundary", async () => {
	const t = setup();
	const file = t.write("my report.md", "# Local result");
	const url = pathToFileURL(join(t.dir, file)).href;
	t.panel.draw({} as ViewState, { width: 130, height: 16, theme: getTheme("eva") }, (_, v) => {
		v.onAssistantLine?.(1, "[Rapor](" + url + ")");
		return [];
	}, false, "a");
	for (const action of ["press", "release"]) {
		t.panel.mouse({ button: 0, action, row: 1, col: 2 } as ParsedMouse, ["Rapor (" + url + ")"], {first: 1, last: 1});
	}
	for (let i = 0; i < 50 && !t.draw().includes("Local result"); i++) await Bun.sleep(10);
	expect(t.draw()).toContain("Local result");
	symlinkSync(join(import.meta.dir, "../../README.md"), join(t.dir, "escape.md"));
	await expect(previewPath("escape.md", t.dir, true)).rejects.toThrow("Proje");
});

test("export copies without replacing files and strips terminal escapes from display", async () => {
	const t = setup();
	const raw = "\x1b]52;c;REJECT\x07visible";
	await t.panel.show(t.write("a.txt", raw));
	expect(t.draw()).not.toContain("REJECT");
	expect(t.panel.command("/preview export b.txt")).toBe(true);
	for (let i = 0; i < 50 && !t.notes.length; i++) await Bun.sleep(10);
	expect(readFileSync(join(t.dir, "b.txt"), "utf8")).toBe(raw);
	t.write("b.txt", "keep");
	t.panel.command("/preview export b.txt");
	for (let i = 0; i < 50 && t.notes.length < 2; i++) await Bun.sleep(10);
	expect(readFileSync(join(t.dir, "b.txt"), "utf8")).toBe("keep");
});

test("mouse controls never take the composer keyboard", async () => {
	const t = setup();
	await t.panel.show(t.write("table.md", "| Row | Value |\n|---|---|\n| A | 17 |"));
	const click = (text: string) => {
		const lines = t.draw().split("\n");
		const row = lines.findIndex(line => line.includes(text));
		expect(row).toBeGreaterThanOrEqual(0);
		const col = ansiVisibleWidth(lines[row].split(text)[0]) + 1;
		for (const action of ["press", "release"])
			t.panel.mouse({ button: 0, action, col, row: row + 1 } as ParsedMouse, lines, null);
	};
	click("[Grafik]");
	expect(t.draw()).toContain("GRAFİK");
	for (const name of ["g", "s", "e", "q", "return", "up"]) expect(t.key(name)).toBe(false);
	click("[Rapor]");
	click("[Tam]");
	expect(t.draw()).not.toContain("CHAT");
	expect(t.key("h")).toBe(false);
	expect(t.draw()).toContain("CHAT 71");
	click("×");
	expect(t.draw()).toBe("CHAT 130");
});

test("SGR wheel follows the pointer without a focus change", async () => {
	const t = setup();
	await t.panel.show(t.write("long.txt", "Top line\n" + "Body\n".repeat(40)));
	expect(t.draw()).toContain("Top line");
	const wheel = (x: number) => t.panel.key({ name: "wheeldown", sequence: `\x1b[<65;${x};6M` } as ParsedKey);
	expect(wheel(12)).toBe(false);
	expect(wheel(106)).toBe(true);
	expect(t.draw()).not.toContain("Top line");
	expect(t.key("g")).toBe(false);
});

test("clicks resolve only against the displayed assistant row", async () => {
	const t = setup();
	t.write("a.md", "first result");
	t.write("b.md", "second result");
	const lines = ["Rapor (./a.md)", "Rapor (./b.md)", "Rapor hazır mı?"];
	t.panel.draw({} as ViewState, { width: 130, height: 16, theme: getTheme("eva") }, (_, v) => {
		v.onAssistantLine?.(1, "[Rapor](./a.md)");
		v.onAssistantLine?.(2, "[Rapor](./b.md)");
		return lines;
	}, false, "a");
	for (const row of [3, 1]) {
		for (const action of ["press", "release"]) {
			t.panel.mouse({ button: 0, action, row, col: 2 } as ParsedMouse, lines, {first: 1, last: 3});
		}
		await Bun.sleep(50);
		if (row === 3) expect(t.notes).toEqual([]);
	}
	const screen = t.draw();
	expect(screen).toContain("first result");
	expect(screen).not.toContain("2/2");
});

test("identical link captions in one assistant answer use the clicked span", async () => {
	const t = setup();
	t.write("a.md", "first result");
	t.write("b.md", "second result");
	const lines = ["Rapor", "Rapor ve Rapor"];
	t.panel.draw({} as ViewState, { width: 130, height: 16, theme: getTheme("eva") }, (_, v) => {
		v.onAssistantLine?.(2, "[Rapor](./a.md)\nRapor ve [Rapor](./b.md)", {
			lines: ["\x1b[4mRapor\x1b[24m", "Rapor ve \x1b[4mRapor\x1b[24m"], index: 1,
		});
		return lines;
	}, false, "a");
	for (const action of ["press", "release"]) {
		t.panel.mouse({ button: 0, action, row: 2, col: 11 } as ParsedMouse, lines, {first: 1, last: 2});
	}
	await Bun.sleep(60);
	expect(t.draw()).toContain("second result");
});
