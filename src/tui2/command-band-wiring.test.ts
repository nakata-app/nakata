// HISTORICAL COMMAND UX — production wiring regression.
//
// Recovered from 6edb7594 ("Port two command-line affordances into svelka":
// live tool output streaming + the tool overlay panel). Proves the
// concrete running command reaches the historical low-level command
// presentation, end to end through the real production seams:
//
//   tool_call.input  → toolPreview(name, input)  → overlay entry.preview
//   overlay entry (status:"live")  → renderActivityBar → "● Bash <command> running"
//                                  → renderToolOverlay → banded panel + output
//
// This is the layer that was invisible in production: a prior refactor blanked
// the activity rail and swapped the overlay for a fabricated grey Braille band
// that never existed in git history. These tests drive the actual preview
// extractor + the historical renderers so a semantic-only abstraction (no
// concrete command) would fail.

import { describe, expect, test } from "bun:test";
import { toolPreview } from "./shared/reducer.ts";
import { getTheme } from "./shared/theme.ts";
import { createToolOverlayController } from "./tool-overlay.ts";
import {
	renderActivityBar,
	renderShellCommandRail,
	renderToolOverlay,
	type ToolOverlayView,
} from "./view.ts";

const theme = getTheme("graphite");
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

/** Mirror of entry.ts upsertOverlayTool: a tool_call becomes a live overlay
 *  entry whose preview is the concrete command via toolPreview. */
function liveOverlayFor(name: string, input: unknown): ToolOverlayView {
	return {
		visible: true,
		entries: [{ id: "t1", name, preview: toolPreview(name, input), output: "", status: "live" }],
	};
}

describe("historical Pi command rail receives the concrete command", () => {
	test("a live cd command has a default band with a fixed Braille glyph while Ctrl+B detail stays hidden", () => {
		const overlay: ToolOverlayView = {
			visible: false,
			entries: [{ id: "t", name: "Bash", preview: "cd src/runtime", output: "secret output", status: "live" }],
		};
		const rail = renderShellCommandRail(overlay, 80, theme);
		const text = strip(rail.join("\n"));
		expect(text).toContain("cd src/runtime");
		expect(text).toContain("⠿");
		expect(text).toContain("Bash");
		expect(text).toContain("running");
		expect(text).not.toContain("secret output");
		// The compact default rail has independent semantic colours for its state,
		// tool name, and command target; the verbose raw-output panel remains Ctrl+B.
		expect(new Set(rail.join("").match(/\x1b\[[0-9;]*m/g) ?? []).size).toBeGreaterThanOrEqual(3);
		expect(renderActivityBar(overlay, 80, theme)).toEqual([]);
		expect(renderToolOverlay(overlay, 80, theme, 8)).toEqual([]);
	});

	test("the default rail ignores other Bash commands, generic tools, and settled commands", () => {
		expect(
			renderShellCommandRail(
				{ visible: false, entries: [{ id: "r", name: "Bash", preview: "rg wire src/", output: "", status: "live" }] },
				80,
				theme,
			),
		).toEqual([]);
		expect(
			renderShellCommandRail(
				{ visible: false, entries: [{ id: "g", name: "Bash", preview: "git status", output: "", status: "live" }] },
				80,
				theme,
			),
		).toEqual([]);
		expect(
			renderShellCommandRail(
				{ visible: false, entries: [{ id: "g", name: "Grep", preview: "rg foo", output: "", status: "live" }] },
				80,
				theme,
			),
		).toEqual([]);
		expect(
			renderShellCommandRail(
				{ visible: false, entries: [{ id: "b", name: "Bash", preview: "ls", output: "", status: "complete" }] },
				80,
				theme,
			),
		).toEqual([]);
	});

	test("a compound command remains pinned when it starts with cd", () => {
		const rail = renderShellCommandRail(
			{ visible: false, entries: [{ id: "c", name: "Bash", preview: "cd /repo && rg foo src/", output: "", status: "live" }] },
			120,
			theme,
		).map(strip);
		expect(rail.join("\n")).toContain("⠿ Bash /repo running");
		expect(rail.join("\n")).toContain("└ $ cd /repo && rg foo src/");
		expect(rail.join("\n")).toContain("ctrl+b for details · ctrl+g to background");
	});

	test("Bash → the exact command appears in the activity rail (● Bash <cmd> running)", () => {
		const overlay = liveOverlayFor("Bash", { command: 'rg "processUserMessage" src/' });
		const rail = renderActivityBar(overlay, 80, theme).map(strip);
		expect(rail.length).toBeGreaterThan(0);
		expect(rail[0]).toContain('rg "processUserMessage" src/');
		expect(rail[0]).toContain("●"); // live status mark
		expect(rail[0]).toContain("running");
		// Never a `$ command` transcript row.
		expect(rail[0]).not.toContain("$ rg");
	});

	test.each([
		["cd", { command: "cd /Users/dev/Projects" }, "cd /Users/dev/Projects"],
		["ls", { command: "ls -la" }, "ls -la"],
		["rg", { command: "rg pattern src/" }, "rg pattern src/"],
		["git", { command: "git diff --stat" }, "git diff --stat"],
		["test", { command: "bun test src/tui2" }, "bun test src/tui2"],
		["cargo", { command: "cargo test" }, "cargo test"],
		["compound", { command: 'cd /repo && rg "foo" src/' }, 'cd /repo && rg "foo" src/'],
	])("Bash %s command reaches the rail verbatim (no fabricated cleaner form)", (_label, input, expected) => {
		const rail = renderActivityBar(liveOverlayFor("Bash", input), 120, theme).map(strip);
		expect(rail[0]).toContain(expected);
	});

	test("the concrete command also reaches the bordered overlay panel", () => {
		const overlay = liveOverlayFor("Bash", { command: "git diff" });
		const panel = renderToolOverlay(overlay, 60, theme, 10).map(strip);
		expect(panel.join("\n")).toContain("git diff");
	});

	test("transient: an empty batch renders nothing (no stale command, no spam)", () => {
		expect(renderActivityBar({ visible: true, entries: [] }, 60, theme)).toEqual([]);
		expect(renderToolOverlay({ visible: true, entries: [] }, 60, theme, 10)).toEqual([]);
	});

	test("the rail tracks the newest command as the batch progresses", () => {
		const overlay: ToolOverlayView = {
			visible: true,
			entries: [
				{ id: "a", name: "Bash", preview: "cd src", output: "", status: "complete" },
				{ id: "b", name: "Grep", preview: "rg wire", output: "", status: "live" },
			],
		};
		const rail = renderActivityBar(overlay, 60, theme).map(strip);
		expect(rail[0]).toContain("rg wire");
		expect(rail[0]).not.toContain("cd src");
	});
});

describe("long-running tool UX", () => {
	test("expanded overlay shows elapsed time for a live Bash command", () => {
		const overlay: ToolOverlayView = {
			visible: true,
			entries: [{ id: "slow", name: "Bash", preview: "grep -rli token /Users/dev", output: "", status: "live", startedAt: 1_000 }],
		};
		const panel = renderToolOverlay(overlay, 100, theme, 10, 196_000).map(strip).join("\n");
		expect(panel).toContain("running · 3:15");
		expect(panel).toContain("grep -rli token /Users/dev");
	});
});

describe("quiet live tool UX", () => {
	test("a live command surfaces prolonged output silence without inventing progress", () => {
		const overlay: ToolOverlayView = {
			visible: true,
			entries: [{ id: "quiet", name: "Bash", preview: "grep -rli token /Users/dev", output: "", status: "live", startedAt: 1_000 }],
		};
		const panel = renderToolOverlay(overlay, 100, theme, 10, 196_000).map(strip).join("\n");
		expect(panel).toContain("no output for 3:15");
		expect(panel).not.toContain("%");
	});

	test("recent streamed output suppresses the quiet-process warning", () => {
		const overlay: ToolOverlayView = {
			visible: true,
			entries: [{ id: "active", name: "Bash", preview: "bun test", output: "still moving", status: "live", startedAt: 1_000, lastOutputAt: 190_000 }],
		};
		const panel = renderToolOverlay(overlay, 100, theme, 10, 196_000).map(strip).join("\n");
		expect(panel).not.toContain("no output for");
	});
});

test("the automatic Bash preview expires without ending the live command", () => {
	let now = 1000;
	const ctl = createToolOverlayController(() => now);
	const { overlay } = ctl;
	const rail = () => renderShellCommandRail(overlay, 96, theme, now);
	ctl.upsertTool("first", "Bash", "cd src && sleep 8");
	expect(rail().length).toBeGreaterThan(0);
	now += 1999;
	ctl.appendOutput("first", "progress");
	ctl.upsertTool("first", "Bash", "cd src && sleep 8");
	expect(rail().length).toBeGreaterThan(0);
	now++;
	expect(rail()).toEqual([]);
	expect(overlay.entries[0]?.status).toBe("live");
	expect(overlay.entries[0]?.lastOutputAt).toBe(2999);
	overlay.visible = true;
	now += 15000;
	expect(strip(renderToolOverlay(overlay, 96, theme, 10, now).join("\n"))).toContain("progress");
	overlay.visible = false;
	expect(rail()).toEqual([]);
	ctl.upsertTool("second", "Bash", "cd src && pwd");
	expect(rail().length).toBeGreaterThan(0);
	ctl.finishTool("second", false);
	expect(rail()).toEqual([]);
	ctl.finishTool("first", true);
	expect(rail()).toEqual([]);
});
