// PRODUCTION TRANSCRIPT E2E — the real turn-state → activity-model → renderView
// pipeline, driven with the exact event flow from the user's screenshot.
//
// This is NOT a renderer-only or reducer-only test: it feeds provider-shaped
// events into the real createTurnState reducer, then renders the resulting
// snapshot through the real renderView. It locks the four production
// regressions together so a fix to one cannot silently reopen another:
//
//   R3  no grey "Let me…" reasoning prose in the transcript
//   R4  no repeated `Thinking…` rows (ONE work phase = ONE activity row)
//   ordering  a tool never splits one assistant sentence
//   band  the concrete live command is available to the Braille band

import { describe, expect, test } from "bun:test";
import { inspectVerbPast } from "../agent/activity.ts";
import { createTurnState } from "../interactive-core/turn-state.ts";
import { getTheme } from "./shared/theme.ts";
import { renderActivityBar, renderView, type ToolOverlayView, type ViewState } from "./view.ts";

const theme = getTheme("graphite");
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

function renderRows(rows: readonly import("../interactive-core/turn-state.ts").TranscriptRow[], toolOverlay?: ToolOverlayView): string[] {
	const state = {
		rows,
		hiddenRows: 0,
		input: "",
		cursor: 0,
		busy: false,
		modelName: "m",
		cwd: "/tmp",
		...(toolOverlay ? { toolOverlay } : {}),
	} as unknown as ViewState;
	return renderView(state, { width: 60, height: 24, theme }).map(strip);
}

describe("production transcript reproduction (real pipeline)", () => {
	// The screenshot flow: reasoning + tools interleaved, then a real answer.
	function buildScreenshotTurn() {
		const st = createTurnState({ maxRows: 200, maxLiveTextBytes: 8192 });
		st.apply({ type: "user", content: "why does 'selam' trigger a disk scan?" });
		// reasoning → command → reasoning → command → reasoning (the spam source)
		st.apply({ type: "thinking", content: "The system is telling me I need to actually do work..." });
		st.apply({ type: "tool_start", id: "c1", name: "Bash", preview: "ls -la /Users/macmini" });
		st.apply({ type: "tool_finish", id: "c1", content: "files", isError: false });
		st.apply({ type: "thinking", content: "This is listing... let me retry" });
		st.apply({ type: "tool_start", id: "s1", name: "Grep", preview: "processUserMessage" });
		st.apply({ type: "tool_finish", id: "s1", content: "4 hits", isError: false });
		st.apply({ type: "thinking", content: "Good, found the issue. Let me now look..." });
		// The assistant's actual user-facing prose, split by a tool mid-sentence.
		st.apply({ type: "text", content: "I found the issue in the " });
		st.apply({ type: "tool_start", id: "r1", name: "Read", preview: "src/router.ts" });
		st.apply({ type: "tool_finish", id: "r1", content: "ok", isError: false });
		st.apply({ type: "text", content: "provider registry." });
		st.apply({ type: "finish" });
		return st;
	}

	test("R3: reasoning prose does not enter the transcript", () => {
		const lines = renderRows(buildScreenshotTurn().snapshot().rows);
		const joined = lines.join("\n");
		const thinkingHeaders = lines.filter((l) => l.includes("Thinking"));
		expect(thinkingHeaders).toHaveLength(0);
		// The full reply is one whole row above the Read card: post-tool prose
		// resumes into the same assistant row (never a broken split).
		expect(joined).toContain("I found the issue in the");
		expect(joined).toContain("provider registry.");
		expect(joined).not.toContain("The system is telling me");
		expect(joined).not.toContain("This is listing");
	});

	test("R4: provider reasoning creates no permanent Thinking rows", () => {
		const lines = renderRows(buildScreenshotTurn().snapshot().rows);
		const thinkingRowCount = lines.filter((l) => l.includes("Thinking")).length;
		expect(thinkingRowCount).toBe(0);
	});

	test("ordering: a tool never splits one assistant sentence", () => {
		const lines = renderRows(buildScreenshotTurn().snapshot().rows);
		const joined = lines.join("\n");
		// The reply is ONE whole sentence; the Read tool card renders BELOW it
		// (the resume invariant: post-tool prose rejoins the row above).
		expect(joined).toContain("I found the issue in the provider registry.");
		const sentence = joined.indexOf("I found the issue in the provider registry.");
		const read = joined.indexOf("src/router.ts");
		expect(read).toBeGreaterThan(-1);
		expect(sentence).toBeGreaterThan(-1);
		expect(read).toBeGreaterThan(sentence);
	});

	test("activity is still visible as a compact semantic summary", () => {
		const lines = renderRows(buildScreenshotTurn().snapshot().rows);
		const joined = lines.join("\n");
		// Real work is summarised (Inspected/Checked/Ran/Searched), not hidden.
		expect(new RegExp(`● (${inspectVerbPast()}|Checked|Ran|Searched|Read)`).test(joined)).toBe(true);
	});

	test("band: the live command is available to the Braille band while a tool runs", () => {
		// Mid-turn snapshot with a live tool + its overlay (as production wires it).
		const st = createTurnState({ maxRows: 200, maxLiveTextBytes: 8192 });
		st.apply({ type: "thinking", content: "let me search" });
		st.apply({ type: "tool_start", id: "s1", name: "Grep", preview: 'rg "wire.send" src/' });
		const overlay: ToolOverlayView = {
			visible: true,
			entries: [{ id: "s1", name: "Grep", preview: 'rg "wire.send" src/', output: "", status: "live" }],
		};
		const rail = renderActivityBar(overlay, 60, theme).map(strip);
		expect(rail[0]).toContain('rg "wire.send" src/');
		expect(rail[0]).not.toContain("$ rg");
	});
});
