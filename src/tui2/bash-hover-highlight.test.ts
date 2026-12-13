import { describe, expect, test } from "bun:test";
import type { TranscriptRow } from "../interactive-core/turn-state.ts";
import { handleMouseEvent } from "./mouse-handler.ts";
import { colorToAnsi, getTheme } from "./shared/theme.ts";
import { isToolCallLine, renderTranscriptRow, renderView } from "./view.ts";

const BASH_COMMAND = "cd ~/Projects/svelka-work && git status --short | head -3";
const BASH_OUTPUT = [" M src/a.ts", " M labs/b.mjs", "?? new.ts"];

const bashRow = (): TranscriptRow =>
	({
		kind: "tool",
		name: "Bash",
		id: "r1",
		status: "complete",
		preview: BASH_COMMAND,
		content: [BASH_COMMAND, ...BASH_OUTPUT].join("\n"),
		collapsed: false,
	}) as never;

const strip = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");
const theme = getTheme("graphite");

describe("bash output hover highlight", () => {
	test("hover yokken çıktı sessiz tonda basılır", () => {
		const lines = renderTranscriptRow(bashRow(), 90, theme, 0, 0, null);
		expect(strip(lines.join("\n"))).toContain("src/a.ts");
	});

	test("hover, ham çıktı komutunu yeniden boyar", () => {
		const plain = renderTranscriptRow(bashRow(), 90, theme, 0, 0, null);
		const hovered = renderTranscriptRow(bashRow(), 90, theme, 0, 0, 0);

		const cmdLine = plain.findIndex((l) => strip(l).startsWith(BASH_COMMAND));
		expect(cmdLine).toBeGreaterThanOrEqual(0);

		// Only the command line is repainted; the text itself is untouched.
		expect(hovered[cmdLine]).not.toBe(plain[cmdLine]);
		expect(strip(hovered[cmdLine]!)).toBe(strip(plain[cmdLine]!));
	});

	test("bash olmayan çıktı satırları boyanmaz", () => {
		const plain = renderTranscriptRow(bashRow(), 90, theme, 0, 0, null);
		const hovered = renderTranscriptRow(bashRow(), 90, theme, 0, 0, 0);

		// " M src/a.ts" is git-status output, not bash. Highlighting it would
		// drop its muted tone, so it must stay byte-identical.
		const gitLine = plain.findIndex((l) => strip(l).includes("src/a.ts"));
		expect(gitLine).toBeGreaterThanOrEqual(0);
		expect(hovered[gitLine]).toBe(plain[gitLine]);
	});

	test("satır sayısı ve metin değişmez", () => {
		const plain = renderTranscriptRow(bashRow(), 90, theme, 0, 0, null);
		const hovered = renderTranscriptRow(bashRow(), 90, theme, 0, 0, 0);
		expect(hovered.length).toBe(plain.length);
		expect(strip(hovered.join("\n"))).toBe(strip(plain.join("\n")));
	});
});

describe("mouse hareketi hover efektini üretir", () => {
	test("motion bitmask'i hover'a çevrilir ve render'ı değiştirir", () => {
		// Terminal'lerde "motion" diye bir action yoktur: pointer hareketi
		// press + 0x20 buton biti olarak gelir.
		const motion = { kind: "mouse", button: 0x20, action: "press", col: 1, row: 3, sequence: "" } as const;
		const idle = { start: null, span: null, contentAnchor: null, held: false } as never;
		const deps = {
			width: 90,
			plainLines: [] as string[],
			scrollOffsetRows: 0,
			overlayOpen: false,
			fullTracking: true,
		} as never;

		const { effects } = handleMouseEvent(idle, motion as never, deps);
		const hover = effects.find((e) => e.type === "hover");
		expect(hover).toBeDefined();
		if (hover?.type !== "hover") return;

		const plain = renderTranscriptRow(bashRow(), 90, theme, 0, 0, null);
		const hovered = renderTranscriptRow(bashRow(), 90, theme, 0, 0, hover.row);
		expect(hovered.join("\n")).not.toBe(plain.join("\n"));
	});
});

describe("araç çağrısı satırı hover bandı", () => {
	// Separate tool rows: the activity stream groups them into one
	// `● Inspected ▾` card with `├─ Run …` / `└─ Read …` tree lines.
	const tool = (id: string, name: string, preview: string, content: string) =>
		({ id, kind: "tool", name, status: "complete", revision: 0, preview, content, collapsed: false }) as never;
	const userRow = { id: "u1", kind: "user", status: "complete", revision: 0, content: "hi" } as never;
	const assistantRow = {
		id: "a1",
		kind: "assistant",
		status: "complete",
		revision: 0,
		content: "Klasör:\n\n```\nsrc\n├─ view.ts\n└─ entry.ts\n```",
	} as never;
	const state = {
		rows: [
			userRow,
			tool("b1", "Bash", "cd ~/Projects/nakata && ls", "a\nb"),
			tool("g1", "Grep", "grep -n hover src", "x:1"),
			tool("r1", "Read", "src/view.ts", "line"),
			assistantRow,
		],
		hiddenRows: 0,
		input: "",
		cursor: 0,
		busy: false,
		modelName: "fixture",
		cwd: "/tmp",
	} as never;
	const viewport = { width: 80, height: 30, theme };
	const frameWith = (hoveredOutputRow: number | null): string[] =>
		renderView({ ...(state as object), hoveredOutputRow } as never, viewport);

	test("isToolCallLine baş ve ağaç satırlarını tanır", () => {
		expect(isToolCallLine("● Ran git status")).toBe(true);
		expect(isToolCallLine("  ├─ Run cd ~/x && ls")).toBe(true);
		expect(isToolCallLine("  └─ Read src/a.ts")).toBe(true);
		expect(isToolCallLine("  some output")).toBe(false);
		expect(isToolCallLine("")).toBe(false);
	});

	test("hover edilen araç satırı bant alır, metin ve diğer satırlar değişmez", () => {
		const plain = frameWith(null);
		const idx = plain.findIndex((l) => strip(l).includes("├─") && strip(l).includes("nakata"));
		expect(idx).toBeGreaterThanOrEqual(0);
		const hovered = frameWith(idx + 1);
		const band = colorToAnsi(theme.userBg, true);
		expect(hovered[idx]!.startsWith(band)).toBe(true);
		expect(strip(hovered[idx]!).trimEnd()).toBe(strip(plain[idx]!).trimEnd());
		for (let i = 0; i < plain.length; i++) if (i !== idx) expect(hovered[i]).toBe(plain[i]);
	});

	test("asistan metnindeki ağaç satırı araç satırı sayılmaz", () => {
		const plain = frameWith(null);
		const idx = plain.findIndex((l) => strip(l).includes("├─ view.ts"));
		expect(idx).toBeGreaterThanOrEqual(0);
		expect(frameWith(idx + 1)).toEqual(plain);
	});
});

describe("1003 any-motion olayları tıklama sayılmaz", () => {
	test("bayat drag anchor varken butonsuz hareket tıklama efekti üretmez", () => {
		// 35 = motion bit (0x20) + "no button" (3). Header satırı fold'a
		// tıklanmış gibi davranmamalı.
		const stale = { start: { row: 1, col: 1 }, span: null, contentAnchor: null, contentSpan: null, held: null, moved: false } as never;
		const deps = {
			width: 90,
			plainLines: ["● Inspected 3 files ▸"],
			scrollOffsetRows: 0,
			overlayOpen: false,
			fullTracking: true,
			copyOnSelect: false,
		};
		const move = { kind: "mouse", button: 35, action: "press", col: 3, row: 1, sequence: "" } as const;
		expect(handleMouseEvent(stale, move as never, deps).effects).toEqual([]);
	});
});
