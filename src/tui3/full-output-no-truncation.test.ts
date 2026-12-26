import { describe, expect, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import type { TranscriptRow } from "../interactive-core/turn-state.ts";
import { sealFleetGroupText } from "../tui2/fleet-store.ts";
import { toolPreview } from "../tui2/shared/reducer.ts";
import { getTui3Theme } from "./theme.ts";
import { renderTui3Thinking } from "./thought-light.ts";
import { renderTui3ToolRow } from "./tool-cards.ts";

function makeRow(overrides: Partial<TranscriptRow>): TranscriptRow {
	return {
		id: "row-1",
		kind: "tool",
		status: "complete",
		content: "",
		revision: 1,
		...overrides,
	};
}

describe("TUI3 & Wire full-output readability (no silent ellipsis clipping)", () => {
	const theme = getTui3Theme("svelka");

	test("sealFleetGroupText preserves full long task and multi-line summary without 72-char truncation", () => {
		const longTask = "Detections port missing real rule batch across all modules and regression suite";
		const longSummary =
			"Görev istendiği haliyle uygulanamaz: ne belirtilen referans kategori/paket yapısı ne de test beklentileri mevcut repoda bulunuyor.\nİkinci satırda tam teşhis özeti korunmalıdır.";
		const sealed = sealFleetGroupText({
			id: "fleet-1",
			label: "👾 agent",
			source: "agent",
			workers: [
				{
					index: 0,
					workerType: "agent",
					task: longTask,
					phase: "done",
					summary: longSummary,
					confidence: 92,
				},
			],
		});
		expect(sealed).toContain(longTask);
		expect(sealed).toContain("mevcut repoda bulunuyor.");
		expect(sealed).toContain("İkinci satırda tam teşhis özeti korunmalıdır. (92%)");
		expect(sealed).not.toContain("kategori/pa…");
	});

	test("WireSend toolPreview and expanded card preserve full multi-line sent message and tool output", () => {
		const msg =
			"Audit #81 düzeltmeleri commitlendi: 0395d94 (coverage parser + frontier gate)\nİkinci satır: tüm yarış testleri (go test -race) temiz geçti.";
		const preview = toolPreview("mcp__wire__wire_send", {
			to: "bea35d76",
			message: msg,
		});
		expect(preview).toBe(`bea35d76 · ${msg}`);
		expect(preview).not.toContain("…");

		const rendered = stripVTControlCharacters(
			renderTui3ToolRow(
				makeRow({
					id: "wire-expanded",
					name: "@activity:run",
					collapsed: false,
					activityTitle: `Ran ${preview.split("\n")[0]}`,
					group: [
						{
							name: "mcp__wire__wire_send",
							preview,
							status: "complete",
							output: "Delivered to bea35d76 (id #42)",
						},
					],
				}),
				100,
				theme,
			).join("\n"),
		);
		expect(rendered).toContain("Audit #81 düzeltmeleri commitlendi: 0395d94");
		expect(rendered).toContain("İkinci satır: tüm yarış testleri (go test -race) temiz geçti.");
		expect(rendered).toContain("Delivered to bea35d76 (id #42)");
	});

	test("expanded settled Thinking renders all lines past the old 40-line cap", () => {
		const lines65 = Array.from({ length: 65 }, (_, i) => `thought-line-${i + 1}`).join("\n");
		const rendered = stripVTControlCharacters(
			renderTui3Thinking(
				makeRow({
					id: "thought-65",
					kind: "thinking",
					status: "complete",
					collapsed: false,
					content: lines65,
					durationMs: 4200,
				}),
				80,
				theme,
				5000,
			).join("\n"),
		);
		expect(rendered).toContain("thought-line-1");
		expect(rendered).toContain("thought-line-65");
	});

	test("expanded Bash and Read cards render all lines without 36-line cap, while collapsed stays compact", () => {
		const lines55 = Array.from({ length: 55 }, (_, i) => `out-line-${i + 1}`).join("\n");

		const collapsedBash = stripVTControlCharacters(
			renderTui3ToolRow(
				makeRow({ id: "b-col", name: "Bash", collapsed: true, preview: "echo test", content: lines55 }),
				80,
				theme,
			).join("\n"),
		);
		expect(collapsedBash).toContain("earlier lines");

		const expandedBash = stripVTControlCharacters(
			renderTui3ToolRow(
				makeRow({ id: "b-exp", name: "Bash", collapsed: false, preview: "echo test", content: lines55 }),
				80,
				theme,
			).join("\n"),
		);
		expect(expandedBash).toContain("out-line-1");
		expect(expandedBash).toContain("out-line-55");
		expect(expandedBash).not.toContain("earlier lines");

		const expandedRead = stripVTControlCharacters(
			renderTui3ToolRow(
				makeRow({ id: "r-exp", name: "Read", collapsed: false, preview: "src/foo.ts", content: lines55 }),
				80,
				theme,
			).join("\n"),
		);
		expect(expandedRead).toContain("out-line-1");
		expect(expandedRead).toContain("out-line-55");
		expect(expandedRead).not.toContain("more lines");
	});
});
