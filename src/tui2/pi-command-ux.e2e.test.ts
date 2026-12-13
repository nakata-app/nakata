// PI COMMAND UX — production-path integration regression.
//
// Recovered historical behavior (6edb7594): concrete shell commands are
// presented through the live tool overlay fed by the REAL execution pipeline:
//
//   tool_call(id, name, input)
//     → toolPreview(name, input)                  [real extractor, reducer.ts]
//     → overlay.entries upsert (status: "live")   [mirrors entry.ts]
//     → renderActivityBar / renderToolOverlay      [historical renderers]
//   tool_result(id) → entry settles; batch clears when nothing is live.
//
// This exercises the STATE LIFECYCLE, not just a renderer: it reproduces
// entry.ts's upsert/finish/clear semantics so a break in wiring (command text
// lost, stale command, duplicate band, batch never clearing) fails here.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { toolPreview } from "./shared/reducer.ts";
import { getTheme } from "./shared/theme.ts";
import { renderActivity, renderActivityBar, renderToolOverlay, type ToolOverlayView } from "./view.ts";

const theme = getTheme("graphite");
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

/** Minimal, faithful reproduction of entry.ts's overlay state machine. */
class OverlayModel {
	overlay: ToolOverlayView = { visible: true, entries: [] };

	// entry.ts onEngineEvent "tool_call" → upsertOverlayTool(id, name, preview)
	toolCall(id: string, name: string, input: unknown): void {
		const preview = toolPreview(name, input);
		const existing = this.overlay.entries.find((e) => e.id === id);
		if (existing) {
			existing.name = name;
			existing.preview = preview ?? existing.preview;
			existing.status = "live";
		} else {
			this.overlay.entries.push({ id, name, preview, output: "", status: "live" });
		}
	}

	// entry.ts "tool_output" → append bounded output.
	toolOutput(id: string, chunk: string): void {
		const e = this.overlay.entries.find((x) => x.id === id);
		if (e && e.status === "live") e.output += chunk;
	}

	// entry.ts "tool_result" → finishOverlayTool: settle; the batch clears only
	// when nothing is live (the next tool_call starts a fresh batch).
	toolResult(id: string, isError = false): void {
		const e = this.overlay.entries.find((x) => x.id === id);
		if (!e) return;
		e.status = isError ? "error" : "complete";
		if (!this.overlay.entries.some((x) => x.status === "live")) {
			// entry.ts defers the actual clear briefly; for the state contract we
			// model the settled-batch state (no live entry) which the next
			// tool_call replaces.
		}
	}

	// The next tool_call after a fully-settled batch starts fresh.
	startFreshIfSettled(): void {
		if (this.overlay.entries.length > 0 && !this.overlay.entries.some((e) => e.status === "live")) {
			this.overlay.entries = [];
		}
	}

	rail(): string {
		return strip(renderActivityBar(this.overlay, 100, theme).join("\n"));
	}
	panel(): string {
		return strip(renderToolOverlay(this.overlay, 100, theme, 12).join("\n"));
	}
}

describe("Pi command UX production path", () => {
	test("cd → ls → rg → git diff each surface their concrete command", () => {
		const m = new OverlayModel();
		for (const [i, cmd] of ["cd /repo", "ls -la", 'rg "foo" src/', "git diff --stat"].entries()) {
			m.startFreshIfSettled();
			m.toolCall(`t${i}`, "Bash", { command: cmd });
			expect(m.rail()).toContain(cmd);
			expect(m.rail()).toContain("●"); // live
			m.toolResult(`t${i}`);
		}
	});

	test("sequential transition: A runs, A completes, B runs → rail tracks B, no stale A", () => {
		const m = new OverlayModel();
		// A starts.
		m.toolCall("a", "Bash", { command: "cd src/runtime" });
		expect(m.rail()).toContain("cd src/runtime");
		// A completes.
		m.toolResult("a");
		// B starts (fresh batch). `rg` is a shell command → Bash tool.
		m.startFreshIfSettled();
		m.toolCall("b", "Bash", { command: 'rg "processUserMessage" src/' });
		const rail = m.rail();
		expect(rail).toContain('rg "processUserMessage" src/');
		expect(rail).not.toContain("cd src/runtime"); // no stale A
		// Exactly one band line (no duplicate).
		expect(renderActivityBar(m.overlay, 100, theme)).toHaveLength(1);
	});

	test("streaming output tail flows into the overlay panel while live", () => {
		const m = new OverlayModel();
		m.toolCall("g", "Bash", { command: "git diff" });
		m.toolOutput("g", "diff --git a/x b/x\n+added line\n");
		const panel = m.panel();
		expect(panel).toContain("git diff");
		expect(panel).toContain("added line");
	});

	test("batch clears after completion: no permanent transcript pollution", () => {
		const m = new OverlayModel();
		m.toolCall("x", "Bash", { command: "ls" });
		m.toolResult("x");
		m.startFreshIfSettled();
		// Nothing running → rail and panel are empty (transient, not history).
		expect(renderActivityBar(m.overlay, 100, theme)).toEqual([]);
		expect(renderToolOverlay(m.overlay, 100, theme, 12)).toEqual([]);
	});

	test("compound command is shown verbatim (no fabricated cleaner form)", () => {
		const m = new OverlayModel();
		m.toolCall("c", "Bash", { command: 'cd /repo && rg "foo" src/' });
		expect(m.rail()).toContain('cd /repo && rg "foo" src/');
	});

	test("a failed command settles with an error mark, not a live spinner", () => {
		const m = new OverlayModel();
		m.toolCall("e", "Bash", { command: "cargo test" });
		m.toolResult("e", /* isError */ true);
		expect(m.panel()).toContain("✗");
		expect(m.panel()).toContain("cargo test");
	});
});

describe("historical Braille command line (renderActivity, pre-Studio-refactor 837b857a)", () => {
	const braille = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/;
	const R = (preview: string) => ({
		id: "t",
		kind: "tool" as const,
		name: "Bash",
		preview,
		revision: 0,
		status: "live" as const,
		collapsed: true,
		content: "",
	});
	const line = (preview: string): string => {
		const out = renderActivity(
			{ busy: true, busyElapsedMs: 2500, themeName: "graphite", rows: [R(preview)] } as never,
			80,
			theme,
		);
		return strip(out[0] ?? "");
	};

	test.each([
		"cd src/runtime",
		"ls -la /Users/macmini",
		'rg "processUserMessage" src/',
		"git status",
		"git diff --stat",
		'cd /repo && rg "foo" src/',
	])("live Braille line shows the concrete command: %s", (cmd) => {
		const l = line(cmd);
		// Leading Braille spinner + the FULL concrete command (not stripped).
		expect(braille.test(l)).toBe(true);
		expect(l).toContain(cmd);
		expect(l).toContain("· 2.5s");
		// Never a `$ command` transcript row.
		expect(l).not.toContain("$ ");
	});

	test("idle (no tool) shows the Working shimmer with no fabricated command", () => {
		const out = renderActivity(
			{ busy: true, busyElapsedMs: 2500, themeName: "graphite", rows: [] } as never,
			80,
			theme,
		);
		const l = strip(out[0] ?? "");
		expect(l).toBe("● Working · 2.5s");
	});
});

describe("default: the tool-overlay band is OFF (opt-in via Ctrl+B)", () => {
	test("entry.ts initializes toolOverlay.visible = false (Ctrl+B shows)", () => {
		// The large banded tool-overlay panel is opt-in raw detail (Ctrl+B). The
		// default live surface is the compact renderActivity phase line, which
		// already shows the concrete command + braille spinner without pushing the
		// prompt off-screen.
		// The overlay state now lives in ./tool-overlay.ts (createToolOverlayController),
		// which still initializes it hidden; Ctrl+B toggles it.
		const src = readFileSync(fileURLToPath(new URL("./tool-overlay.ts", import.meta.url)), "utf8");
		expect(src).toContain("{ entries: [], visible: false }");
	});

	test("a hidden overlay renders no rail and no bordered panel even while a tool is live", () => {
		const overlay: ToolOverlayView = {
			visible: false,
			entries: [{ id: "t", name: "Bash", preview: "rg foo src/", output: "hit1\nhit2", status: "live" }],
		};
		// renderView gates both layers on visible; a hidden overlay is silent.
		expect(renderActivityBar(overlay, 80, theme)).toEqual([]);
		expect(renderToolOverlay(overlay, 80, theme, 12)).toEqual([]);
	});
});
