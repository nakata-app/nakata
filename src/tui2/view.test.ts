import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { inspectVerb } from "../agent/activity.ts";
import type { TranscriptRow } from "../interactive-core/turn-state.ts";
import { ansiVisibleWidth, renderStreamedMarkdown } from "./markdown.ts";
import { classifyOwnership, type RawHunk } from "./ownership.ts";
import { createQuestionState } from "./question-state.ts";
import { colorToAnsi, diffAddFg, getTheme, themeNames } from "./shared/theme.ts";
import { activityKind, 
	decidePasteChip,
	diffViewerMaxScroll,
	filteredSessionPanelItems,
	formatPermissionDetail,
	groupCountsLine,
	groupExplorationRows,
	humanArgHint,
	inlineMarkdown,
	LOGO_LINES,
	lastActivityPhase,
	liveActivityPhase,
	mcpDisplayName,
	ownershipCountsLine,parseDiffCounts,
	renderActivity,
	renderActivityBar,
	renderAnswerOverlay,
	renderAttachmentCards,
	renderBtwOverlay,
	renderDiffViewer,
	renderEffortPicker,
	renderFleetGroup,
	renderFleetSeal,
	renderGoalStatus,
	renderHelpPanel,
	renderImageWizard,
	renderInput,
	renderInsightsPanel,
	renderMenu,
	renderModelPicker,
	renderOwnershipBlock,
	renderOwnershipTree,
	renderPermission,
	renderQuestion,
	renderQueued,
	renderReverseSearch,
	renderRotatingTip,
	renderSessionDiff,
	renderSessionPanel,
	renderSessionPicker,
	renderShellCommandRail,
	renderSkillPicker,
	renderStatusBar,
	renderThemePicker,
	renderToolOverlay,
	renderTranscriptRow,
	renderTurnSummary,
	renderVerdict,
	renderView,
	renderWhatsAppSetup,
	renderWireDock,
	renderWireInbox,
	renderWirePicker,
	renderWirePresence,
	renderWirePresenceBadge,
	selectedSessionPanelItem,
	shiftPasteChip,
	shiftPasteChips,
	shouldAnimateEffortPicker,
} from "./view.ts";
import { generateWelcomeTitle } from "./welcome-sessions.ts";

// Isolate the runtime home so provider config (resolveApiKeys) cannot read the
// host's real ~/.svelka/auth.json gateway token. Without this, the "(no key)"
// branch in the model picker is skipped whenever the host has a stored token,
// making the test host-dependent. runtimeHome() resolves SVELKA_RUNTIME_HOME
// first, so pinning it to an empty temp dir is enough; homedir() (used for cwd
// below) reads the OS passwd home and is unaffected.
const REAL_RUNTIME_HOME = process.env.SVELKA_RUNTIME_HOME;
const TEST_HOME = mkdtempSync(join(tmpdir(), "svelka-tui2-view-home-"));
process.env.SVELKA_RUNTIME_HOME = TEST_HOME;
process.on("exit", () => {
	if (REAL_RUNTIME_HOME === undefined) delete process.env.SVELKA_RUNTIME_HOME;
	else process.env.SVELKA_RUNTIME_HOME = REAL_RUNTIME_HOME;
	try {
		rmSync(TEST_HOME, { recursive: true, force: true });
	} catch {
		/* best-effort cleanup */
	}
});

const theme = getTheme("graphite");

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

const W = 40;

function stripAnsi(s: string): string {
	// Drop SGR colour codes and OSC 8 hyperlink wrappers; hyperlink emission
	// depends on the host terminal, so assertions must not see them.
	return s.replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, "").replace(/\x1b\[[0-9;]*m/g, "");
}

function row(partial: Partial<TranscriptRow> & { kind: TranscriptRow["kind"] }): TranscriptRow {
	return {
		id: "r1",
		revision: 0,
		content: "",
		status: "complete",
		...partial,
	} as TranscriptRow;
}

describe("inlineMarkdown", () => {
	test("plain text passes through", () => {
		expect(inlineMarkdown("hello world", theme)).toBe("hello world");
	});
	test("inline code is painted", () => {
		expect(inlineMarkdown("use `x` now", theme)).toContain("\x1b[");
	});
	test("bold is painted", () => {
		expect(inlineMarkdown("**bold**", theme)).toContain("\x1b[1m");
	});
	test("bare url is painted as link", () => {
		expect(inlineMarkdown("see https://x.dev now", theme)).toContain("\x1b[");
	});
});

describe("renderTranscriptRow", () => {
	test("assistant plain text wraps to width", () => {
		const lines = renderTranscriptRow(
			row({ kind: "assistant", content: "a".repeat(100) }),
			W,
			theme,
		);
		expect(lines.length).toBeGreaterThan(1);
		expect(stripAnsi(lines[0]!).length).toBeLessThanOrEqual(W);
	});
	test("assistant row paints plain markdown with no background band", () => {
		const userLines = renderTranscriptRow(
			row({ kind: "user", content: "hey" }),
			30,
			theme,
		).join("\n");
		const assistantLines = renderTranscriptRow(
			row({ kind: "assistant", content: "answer" }),
			30,
			theme,
		).join("\n");
		const userBand = colorToAnsi(theme.userBg, true);
		expect(userLines).toContain(userBand); // user keeps its band
		expect(assistantLines).not.toContain(userBand); // assistant is a plain surface
		expect(assistantLines).toContain("answer");
	});
	test("user row strips injected standing preferences and dynamic task context from display", () => {
		const raw =
			"az onxe bi aession kapandi agy veya nakata hangisiydi 22:40 sonrasi\n\n" +
			"[standing user preferences, follow in this reply: do not ask what to do after a greeting]\n\n" +
			"[dynamic task context]\n# Current date\nToday is Thursday";
		const rendered = renderTranscriptRow(
			row({ kind: "user", content: raw }),
			80,
			theme,
		).join("\n");
		expect(rendered).toContain("az onxe bi aession kapandi agy veya nakata hangisiydi 22:40 sonrasi");
		expect(rendered).not.toContain("[standing user preferences");
		expect(rendered).not.toContain("[dynamic task context]");
		expect(rendered).not.toContain("# Current date");
	});
	test("user and assistant rows show the old clock and expand it to a date", () => {
		const createdAt = new Date(2026, 7, 9, 16, 38).getTime();
		const compact = renderTranscriptRow(
			row({ kind: "assistant", content: "answer", createdAt }),
			60,
			theme,
			0,
		).map(stripAnsi);
		const expanded = renderTranscriptRow(
			row({ kind: "assistant", content: "answer", createdAt }),
			60,
			theme,
			1,
		).map(stripAnsi);
		expect(compact[0]!.trim()).toMatch(/4:38(?:\s?PM)?$/i);
		// One activation reveals a locale-formatted full local date and exact time.
		expect(expanded[0]!.trim()).toContain("2026");
		expect(expanded[0]!.trim()).toMatch(/4:38:00(?:\s?PM)?$/i);
	});
	test("user attachment cards restore the old image/video metadata chrome", () => {
		const lines = renderTranscriptRow(
			row({
				kind: "user",
				content: "inspect [Image #1]",
				attachments: [
					{
						kind: "image",
						name: "forme-vibe-hero.png",
						mediaType: "image/png",
						path: "/Users/macmini/Desktop/forme-vibe-hero.png",
						width: 2560,
						height: 2966,
						sizeBytes: 1_003_725,
					},
				],
			}),
			80,
			theme,
		).map(stripAnsi);
		expect(lines.join("\n")).toContain(
			"Image #1 · PNG · 2560x2966 · 980.2 KB · forme-vibe-hero.png",
		);
		expect(lines.join("\n")).toContain("Path: /Users/…/forme-vibe-hero.png");
		expect(lines.every((line) => line.length <= 80)).toBe(true);
	});
	test("image attachment renders a native terminal thumbnail when supported", () => {
		const prev = process.env.TERM_PROGRAM;
		// Inside tmux/screen, or with graphics turned off, detection correctly
		// returns no protocol; clear those so the test does not depend on where
		// it runs.
		const muted = { TMUX: process.env.TMUX, STY: process.env.STY, SVELKA_TERMINAL_GRAPHICS: process.env.SVELKA_TERMINAL_GRAPHICS };
		for (const key of Object.keys(muted)) delete process.env[key];
		process.env.TERM_PROGRAM = "iTerm.app";
		try {
			const lines = renderAttachmentCards(
				[
					{
						kind: "image",
						name: "shot.png",
						mediaType: "image/png",
						path: "/tmp/shot.png",
						width: 800,
						height: 600,
						thumbnailBase64: "aGVsbG8=",
					},
				],
				80,
				theme,
			);
			expect(lines[0]).toContain("\x1b]1337;File=inline=1");
			expect(lines[0]).toContain("aGVsbG8=");
		} finally {
			if (prev === undefined) delete process.env.TERM_PROGRAM;
			else process.env.TERM_PROGRAM = prev;
			for (const [key, value] of Object.entries(muted)) {
				if (value !== undefined) process.env[key] = value;
			}
		}
	});
	test("image attachment without terminal support stays text-only", () => {
		const prev = process.env.TERM_PROGRAM;
		const prevTerm = process.env.TERM;
		process.env.TERM_PROGRAM = "";
		process.env.TERM = "xterm";
		try {
			const lines = renderAttachmentCards(
				[
					{
						kind: "image",
						name: "shot.png",
						mediaType: "image/png",
						path: "/tmp/shot.png",
						width: 800,
						height: 600,
						thumbnailBase64: "aGVsbG8=",
					},
				],
				80,
				theme,
			);
			expect(lines.join("\n")).not.toContain("\x1b]1337;File=inline=1");
			expect(lines.join("\n")).toContain("Image #1");
		} finally {
			if (prev === undefined) delete process.env.TERM_PROGRAM;
			else process.env.TERM_PROGRAM = prev;
			if (prevTerm === undefined) delete process.env.TERM;
			else process.env.TERM = prevTerm;
		}
	});
	test("assistant fenced code is painted", () => {
		const lines = renderTranscriptRow(
			row({ kind: "assistant", content: "```\ncode\n```" }),
			W,
			theme,
		);
		expect(lines.join("\n")).toContain("\x1b[");
	});
	test("completed tool row renders a quiet action line + muted output preview", () => {
		const lines = renderTranscriptRow(
			row({
				kind: "tool",
				name: "Bash",
				preview: "ls -la",
				content: "one\ntwo",
				status: "complete",
			}),
			W,
			theme,
		);
		const text = lines.map(stripAnsi).join("\n");
		// Canonical Studio grammar: `● Run <command>` — no shell prompt.
		expect(stripAnsi(lines.join("\n"))).toContain("Run ls -la");
		expect(stripAnsi(lines.join("\n"))).not.toContain("$ ls -la");
		expect(text).toContain("ls -la");
		expect(text).toContain("one");
		expect(text).toContain("two");
		// Generic tools stay on the normal surface; only a live Bash rail is banded.
		expect(lines.some((line) => line.includes("48;2;40;50;40"))).toBe(false);
	});
	test("compact timeline uses capitalised Studio verb labels for common tools", () => {
		// The compact timeline has no surrounding execution band; the head is [0].
		const action = (name: string, preview: string) =>
			stripAnsi(
				renderTranscriptRow(
					row({ kind: "tool", name, preview, status: "complete" }),
					120,
					theme,
				)[0]!,
			).trim();
		// Canonical Studio grammar: a capitalised display Label, then the target.
		expect(action("WebFetch", "https://example.com/docs")).toContain("Fetch");
		expect(action("WebFetch", "https://example.com/docs")).toContain(
			"https://example.com/docs",
		);
		expect(action("LS", "src/tui2")).toContain("List");
		expect(action("LS", "src/tui2")).toContain("src/tui2");
	});
	test("a raw JSON argument preview is humanised, never dumped verbatim", () => {
		// Regression: non-MCP tools (SetGoal, etc.) whose preview is a JSON arg blob
		// used to print the whole object into the timeline, filling the screen. It
		// must now collapse to a short `key: value…` hint like the MCP path.
		const head = stripAnsi(
			renderTranscriptRow(
				row({
					kind: "tool",
					name: "SetGoal",
					preview: '{"acceptanceCriteria":[{"description":"x","required_checks":["check:a"]}],"description":"do the thing"}',
					status: "complete",
				}),
				120,
				theme,
			)[0]!,
		);
		// The raw JSON must not appear verbatim — no braces, no nested keys.
		expect(head).not.toContain('{"acceptanceCriteria"');
		expect(head).not.toContain("required_checks");
		expect(head).not.toContain("description");
		// It collapses to a short shape summary of the first key.
		expect(head).toContain("acceptanceCriteria: [1 item]");
		// Plain-text previews still pass through unchanged.
		const plain = stripAnsi(
			renderTranscriptRow(
				row({ kind: "tool", name: "Bash", preview: "ls -la", status: "complete" }),
				120,
				theme,
			)[0]!,
		);
		expect(plain).toContain("ls -la");
	});
	test("completed question card matches the legacy compact action", () => {
		const lines = renderTranscriptRow(
			row({
				kind: "tool",
				name: "AskUserQuestion",
				preview: "Which direction?",
				content: "Q: Which direction?\nA: Exact parity",
				status: "complete",
				collapsed: true,
			}),
			W,
			theme,
		).map(stripAnsi);
		expect(lines[0]).toContain("Asked a question");
		expect(lines.join("\n")).toContain("Which direction?");
		expect(lines.join("\n")).not.toContain("Q: Which direction?");
	});
	test("updated plan renders the full old todo checklist", () => {
		const lines = renderTranscriptRow(
			row({
				kind: "tool",
				name: "update_plan",
				status: "complete",
				planItems: [
					{ text: "Find the parity gap", status: "completed" },
					{ text: "Fix the terminal", status: "in_progress" },
					{ text: "Verify PTY", status: "pending" },
				],
			}),
			60,
			theme,
		).map(stripAnsi);
		expect(lines.map((s) => s.trimEnd())).toEqual([
			"● Plan",
			"  ├ ⟦✓⟧ Find the parity gap",
			"  ├ ⟦▸⟧ Fix the terminal",
			"  └ ⟦ ⟧ Verify PTY",
		]);
	});
	test("live compact restores the old Compact and Compacting clock", () => {
		const createdAt = 10_000;
		const lines = renderTranscriptRow(
			row({
				kind: "tool",
				name: "Compact",
				preview: "Compressing…",
				status: "live",
				createdAt,
			}),
			60,
			theme,
			0,
			18_100,
		).map(stripAnsi);
		expect(lines.map((s) => s.trimEnd())).toEqual(["● Compact", "  └ Compacting… 8.1s"]);
	});
	test("edit tool row renders the real +/- diff instead of the generic result", () => {
		const lines = renderTranscriptRow(
			row({
				kind: "tool",
				name: "Edit",
				preview: "src/a.ts",
				diff: "-old\n+new",
				content: "updated",
				status: "complete",
			}),
			W,
			theme,
		);
		const text = lines.map(stripAnsi).join("\n");
		// `● Edit target`, then the diff expanded below (diff IS the result).
		expect(stripAnsi(lines.join("\n"))).toContain("Edit");
		expect(text).toContain("Edit src/a.ts");
		expect(text).toContain("-old");
		expect(text).toContain("+new");
		expect(text).not.toContain("updated");
	});
	test("tool heads use Studio-CLI grammar, never raw tool ids", () => {
		const head = (r: object) =>
			stripAnsi(
				renderTranscriptRow(
					row({ status: "complete", collapsed: true, ...r } as never),
					W,
					theme,
				)[0] ?? "",
			);
		// plan/todo tools never leak the camelCase id
		expect(head({ kind: "tool", name: "TodoWrite" })).toContain("Updated plan");
		expect(head({ kind: "tool", name: "TodoWrite" })).not.toContain("TodoWrite");
		expect(head({ kind: "tool", name: "update_plan" })).toContain("Updated plan");
		// question / image / delegate read as words
		expect(head({ kind: "tool", name: "AskUserQuestion" })).toContain("Asked");
		// a verify-phase bash reads as Verified, not Run
		expect(
			head({ kind: "tool", name: "Bash", preview: "bun test", activityPhase: "verify", content: "9 passed" }),
		).toContain("Verified");
	});
	test("Grep head surfaces the match count and hides collapsed body", () => {
		const lines = renderTranscriptRow(
			row({ kind: "tool", name: "Grep", preview: "useState", content: "3 matches found", collapsed: true, status: "complete" }),
			W,
			theme,
		);
		const text = lines.map(stripAnsi).join("\n");
		expect(text).toContain("3 match"); // count in the head
		// collapsed discovery output is NOT repeated below the head
		expect(lines.length).toBe(1);
	});
	test("collapsed Read shows only the head, no stray '...' body", () => {
		const lines = renderTranscriptRow(
			row({ kind: "tool", name: "Read", preview: "a.ts", content: "file body", collapsed: true, status: "complete" }),
			W,
			theme,
		);
		expect(lines.length).toBe(1);
		expect(stripAnsi(lines[0]!)).toContain("Read a.ts");
	});
	test("Write shows 'Create <file>  N lines', not 'Edit' + diff", () => {
		const lines = renderTranscriptRow(
			row({
				kind: "tool",
				name: "Write",
				preview: "src/new.ts",
				content: "a\nb\nc",
				collapsed: true,
				status: "complete",
			}),
			W,
			theme,
		);
		const text = lines.map(stripAnsi).join("\n");
		expect(text).toContain("Create src/new.ts");
		expect(text).toContain("3 lines");
		expect(text).not.toContain("Edit src/new.ts");
	});
	test("expanded edit diff shows a line-number gutter from the hunk header", () => {
		const lines = renderTranscriptRow(
			row({
				kind: "tool",
				name: "Edit",
				preview: "view.ts",
				collapsed: false,
				diff: "@@ -4491,3 +4491,3 @@\n ctx\n-old line\n+new line\n after",
				status: "complete",
			}),
			W,
			theme,
		);
		const text = lines.map(stripAnsi).join("\n");
		expect(text).toContain("4491"); // context line number from hunk header
		expect(text).toContain("4492 -old line"); // removed keeps old number
		expect(text).toContain("4492 +new line"); // added keeps new number
		expect(text).not.toContain("@@"); // hunk header still hidden
	});
	test("expanded edit diff expands tabs so the painted rows stay one visual line", () => {
		const lines = renderTranscriptRow(
			row({
				kind: "tool",
				name: "Edit",
				preview: "src/a.ts",
				collapsed: false,
				diff: '@@ -1,2 +1,3 @@\n-\tcase "done":\n+\t\t\tconst released = true;\n \t\t\tbreak;',
				status: "complete",
			}),
			100,
			theme,
		);
		for (const line of lines) {
			// A raw \t counts as one cell in the width math but draws up to 8
			// columns, which shifted the gutter and wrapped the background padding.
			const plain = stripAnsi(line);
			expect(line).not.toContain("\t");
			if (/^\s*\d+ [+-]/.test(plain)) expect(ansiVisibleWidth(line)).toBe(100);
		}
		// Header + one row per diff line; a tab-measured overflow adds a stray row.
		expect(lines.length).toBe(4);
	});
	test("expanded edit head shows +N -M count and hides the @@ hunk header", () => {
		const lines = renderTranscriptRow(
			row({
				kind: "tool",
				name: "Edit",
				preview: "src/a.ts",
				collapsed: false,
				diff: "@@ -10,3 +10,3 @@\n ctx\n-old\n+new\n more",
				status: "complete",
			}),
			W,
			theme,
		);
		const text = lines.map(stripAnsi).join("\n");
		expect(text).toContain("+1 -1"); // change count on the head, even when expanded
		expect(text).not.toContain("@@"); // hunk header is noise, hidden
		expect(text).toContain("-old");
		expect(text).toContain("+new");
	});
	test("live MCP row reads a clean 'server · action' label, never raw name/JSON", () => {
		const lines = renderTranscriptRow(
			row({ kind: "tool", name: "mcp__wire__wire_discover", status: "live" }),
			W,
			theme,
		);
		const first = stripAnsi(lines.join("\n"));
		// Human label, not the raw "wire.wire_discover({})".
		expect(first).toContain("wire · discover");
		expect(first).not.toContain("wire_discover");
		expect(first).not.toContain("({})");
		// Live rows lead with a state marker glyph (same quiet ● as completed),
		// not a "running" word or a spinner; state reads via the marker colour.
		expect(first).toContain("●");
		expect(first).not.toContain("running");
	});
	test("mcpDisplayName turns raw mcp__ names into clean 'server · action'", () => {
		expect(mcpDisplayName("mcp__wire__wire_inbox")).toBe("wire · inbox");
		expect(mcpDisplayName("mcp__wire__wire_discover")).toBe("wire · discover");
		expect(mcpDisplayName("mcp__mnemonics__mnemonics_recent")).toBe("mnemonics · recent");
		expect(mcpDisplayName("mcp__zeus__zeus_spawn")).toBe("⚡ Zeus spawn");
		expect(mcpDisplayName("Bash")).toBeNull(); // non-mcp untouched
	});
	test("humanArgHint never leaks raw JSON, collapses single values", () => {
		expect(humanArgHint("{}")).toBe("");
		expect(humanArgHint('{"server":"wire"}')).toBe("wire"); // identifying key -> bare value
		expect(humanArgHint('{"limit":3}')).toBe("limit: 3");
		expect(humanArgHint('{"query":"hello","n":2}')).toBe("query: hello");
		expect(humanArgHint("ls -la")).toBe("ls -la"); // non-JSON preview passes through
		expect(humanArgHint(`{"query":"${"x".repeat(80)}"}`)).toContain("…"); // long value truncated
		const truncated = humanArgHint(
			'{"summary":"Objective: belirsiz — kullanıcı \\"bugün bana ne\\" dedi, tam istek netleş',
		);
		expect(truncated).toContain("Objective: belirsiz");
		expect(truncated).not.toContain("{");
		expect(truncated).not.toContain('\\"');
	});
	test("system error row is painted with error colour", () => {
		const lines = renderTranscriptRow(
			row({ kind: "system", content: "boom", status: "error" }),
			W,
			theme,
		);
		expect(lines[0]).toContain("\x1b[");
	});
	test("verification cards keep breathing rows without a divider", () => {
		const lines = renderTranscriptRow(
			row({
				kind: "system",
				content: "─── verification · ~ VERDICT: PARTIAL ───\n\nEvidence",
			}),
			W,
			theme,
		).map(stripAnsi);
		expect(lines[0]).toBe("");
		const body = lines.slice(1, -1);
		expect(body.join("\n")).toContain("verification");
		expect(body).toContain("");
		expect(body.join("\n")).toContain("Evidence");
		expect(lines.filter((line) => line === "─".repeat(W))).toHaveLength(0);
		expect(lines.join("\n")).not.toContain("───");
		expect(lines.at(-1)).toBe("");
	});
	test("recap cards get the same section spacing", () => {
		const lines = renderTranscriptRow(
			row({ kind: "system", content: "※ recap:\nPrimary Request and Intent:\ntimestamp toggle" }),
			W,
			theme,
		).map(stripAnsi);
		expect(lines).toEqual(["", "※ recap:", "Primary Request and Intent:", "timestamp toggle", ""]);
		expect(lines.filter((line) => line === "─".repeat(W))).toHaveLength(0);
	});
	test("recap cards render with the warm accent color, not grey", () => {
		const raw = renderTranscriptRow(
			row({ kind: "system", content: "※ recap:\nPrimary Request and Intent:\ntimestamp toggle" }),
			W,
			theme,
		).join("\n");
		expect(raw).toContain(colorToAnsi(theme.permission));
		expect(raw).not.toContain(colorToAnsi(theme.system));
	});
	test("major activity renders a phase header + indented message", () => {
		const lines = renderTranscriptRow(
			row({
				kind: "activity",
				content: "Şimdi dosyayı okuyup yapıyı netleştireceğim.",
				phase: "investigating",
				importance: "major",
			}),
			W,
			theme,
		).map(stripAnsi);
		expect(lines[0]).toContain(`● ${inspectVerb()}`);
		expect(lines.join("\n")).toContain("Şimdi dosyayı okuyup");
	});
	test("activity narration renders inline markdown (bold) instead of leaking markers", () => {
		const lines = renderTranscriptRow(
			row({
				kind: "activity",
				content: "**860/860 test geçti.** Üç bug düzeldi.",
				phase: "investigating",
				importance: "major",
			}),
			W,
			theme,
		);
		const raw = lines.join("\n");
		expect(raw).toContain("\x1b[1m");
		expect(stripAnsi(raw)).not.toContain("**");
		const quiet = renderTranscriptRow(
			row({
				kind: "activity",
				content: "**860/860 test geçti.**",
				phase: "investigating",
				importance: "quiet",
			}),
			W,
			theme,
		).join("\n");
		expect(quiet).toContain("\x1b[1m");
		expect(stripAnsi(quiet)).not.toContain("**");
	});
	test("quiet activity renders a coloured flow marker, no phase header", () => {
		const lines = renderTranscriptRow(
			row({
				kind: "activity",
				content: "Bakıyorum",
				phase: "implementing",
				importance: "quiet",
			}),
			W,
			theme,
		);
		expect(stripAnsi(lines.join("\n"))).toContain("• Bakıyorum");
		expect(stripAnsi(lines.join("\n"))).not.toContain("● Implementing");
		expect(lines.join("\n")).toContain(colorToAnsi(theme.question));
	});
	test("activity without a phase renders as a quiet aside", () => {
		const lines = renderTranscriptRow(
			row({ kind: "activity", content: "Sadece not." }),
			W,
			theme,
		).map(stripAnsi);
		expect(lines.join("\n")).toContain("• Sadece not.");
		expect(lines.join("\n")).not.toContain("● ");
	});
	test("lastActivityPhase scans back to the last narrated phase", () => {
		const rows = [
			row({ kind: "user", content: "q", status: "complete" }),
			row({ kind: "assistant", content: "text", status: "complete" }),
			row({ kind: "activity", content: "A", phase: "investigating", status: "complete" }),
			row({ kind: "activity", content: "B", phase: "implementing", status: "complete" }),
			row({ kind: "tool", name: "Edit", content: "x", status: "complete" }),
		];
		expect(lastActivityPhase(rows)).toBe("implementing");
	});

	test("lastActivityPhase stops at a user/assistant boundary", () => {
		const rows = [
			row({ kind: "activity", content: "old", phase: "investigating", status: "complete" }),
			row({ kind: "user", content: "new q", status: "complete" }),
			row({ kind: "activity", content: "no phase", status: "complete" }),
		];
		expect(lastActivityPhase(rows)).toBeNull();
	});

	test("liveActivityPhase leaves standalone reasoning to the Working status", () => {
		const rows = [
			row({ kind: "activity", content: "Şimdi uyguluyorum", phase: "implementing", status: "complete" }),
			row({ kind: "thinking", content: "plan", status: "live", collapsed: true }),
		];
		const phase = liveActivityPhase(rows);
		// The bar itself supplies the stable Working fallback. This helper only
		// reports concrete semantic activity, so it cannot flash an old phase.
		expect(phase).toBeNull();
	});
	test("collapsed thinking renders a single header line", () => {
		const lines = renderTranscriptRow(
			row({ kind: "thinking", content: "line one\nline two\nline three", collapsed: true }),
			W,
			theme,
		);
		expect(lines.length).toBe(1);
		// graphite theme + collapsed + complete (not live) -> "• Thinking… ▸"
		expect(stripAnsi(lines[0]!)).toContain("Thinking");
		expect(stripAnsi(lines[0]!)).not.toContain("line one");
	});
	test("live thinking header stays static (no shimmer, no white sweep)", () => {
		const live = row({ kind: "thinking", content: "plan", status: "live", collapsed: true });
		const t0 = renderTranscriptRow(live, W, theme, 0, 0)[0]!;
		const t600 = renderTranscriptRow(live, W, theme, 0, 600)[0]!;
		// Text AND bytes are identical across the animation clock: the transcript
		// must never repaint just because time moved.
		expect(stripAnsi(t0)).toBe(stripAnsi(t600));
		expect(t0).toBe(t600);
		// No white SWEEP animation: the header is static across the clock. (The
		// header colour itself may be white — what matters is it never changes with
		// time, which the byte-equality check above already guarantees.)
	});
	test("live thinking header shows elapsed time derived from the animation clock", () => {
		const live = row({
			kind: "thinking",
			content: "plan",
			status: "live",
			collapsed: true,
			createdAt: 1000,
		});
		const t0 = renderTranscriptRow(live, W, theme, 0, 1000)[0]!;
		const t1500 = renderTranscriptRow(live, W, theme, 0, 2500)[0]!;
		expect(stripAnsi(t0)).toContain("0ms");
		expect(stripAnsi(t1500)).toContain("1s");
	});
	test("live thinking expansion exposes the bounded provider-visible detail", () => {
		const lines = renderTranscriptRow(
			row({
				kind: "thinking",
				content: "Doğru. Doğru. Doğru.",
				status: "live",
				collapsed: false,
			}),
			W,
			theme,
		);
		expect(lines).toHaveLength(2);
		expect(stripAnsi(lines.join("\n"))).toContain("Doğru");
	});
	test("completed expanded thinking still shows its body", () => {
		const lines = renderTranscriptRow(
			row({
				kind: "thinking",
				content: "plan complete",
				status: "complete",
				collapsed: false,
			}),
			W,
			theme,
		);
		expect(stripAnsi(lines.join("\n"))).toContain("plan complete");
	});
	test("a live thinking row is never labelled as terminal reasoning", () => {
		const lines = renderTranscriptRow(
			row({
				kind: "thinking",
				content: "hâlâ düşünüyor",
				status: "live",
				collapsed: false,
				reasoningOnly: true,
			}),
			W,
			theme,
		);
		expect(stripAnsi(lines[0]!)).not.toContain("no final answer was produced this turn");
	});
	test("collapsed tool renders name only, no preview", () => {
		const long = Array.from({ length: 30 }, (_, i) => `out ${i + 1}`).join("\n");
		const lines = renderTranscriptRow(
			row({ kind: "tool", name: "Bash", preview: "npm ci", content: long, status: "complete", collapsed: true }),
			W,
			theme,
		);
		const joined = stripAnsi(lines.join("\n"));
		// Collapsed: `● Run <cmd>` head + a `... (N earlier lines, ctrl+o to expand)`
		// hint + a short TAIL preview. Early lines are hidden.
		expect(joined).toContain("Run npm ci");
		expect(joined).not.toContain("$ npm ci"); // no shell prompt in the transcript
		expect(joined).toContain("out 30"); // tail shown
		expect(joined).not.toContain("out 5"); // an early line is hidden
	});

	test("collapsed command help keeps the diagnostic visible", () => {
		const content = [
			"warning: Not a git repository. Use --no-index to compare two paths outside a working tree",
			"usage: git diff --no-index [<options>] <path> <path>",
			...Array.from({ length: 40 }, (_, i) => `option ${i + 1}`),
			"--pickaxe-all show all changes",
		].join("\n");
		const collapsed = stripAnsi(renderTranscriptRow(
			row({ kind: "tool", name: "Bash", preview: "git diff x | head -60", content, status: "complete", collapsed: true }),
			W,
			theme,
		).join("\n"));
		expect(collapsed).toContain("warning: Not a git repository");
		expect(collapsed).toContain("ctrl+o · 42 more lines");
		expect(collapsed).not.toContain("--pickaxe-all");
	});

	test("collapsed command help cannot fill the screen with one warning", () => {
		const content = [`warning: ${"x".repeat(10_000)}`, "usage: command", ...Array(40).fill("option")].join("\n");
		const lines = renderTranscriptRow(
			row({ kind: "tool", name: "Bash", preview: "bad command", content, status: "complete", collapsed: true }),
			40,
			theme,
		).map(stripAnsi);
		expect(lines.length).toBeLessThanOrEqual(4);
		expect(lines.every((line) => line.length <= 40)).toBe(true);
		expect(lines.join("\n")).toContain("warning:");
	});
	test("collapsed edit tool keeps the +/- diff visible (diff IS the result)", () => {
		const lines = renderTranscriptRow(
			row({
				kind: "tool",
				name: "Edit",
				preview: "src/a.ts",
				diff: "-old\n+new",
				content: "updated",
				status: "complete",
				collapsed: true,
			}),
			W,
			theme,
		);
		const text = lines.map(stripAnsi).join("\n");
		// Collapsed edit folds the diff into a `+1 -1` summary on the head; the
		// diff body and generic content both hide (diff reveals on expand).
		expect(stripAnsi(lines.join("\n"))).toContain("Edit src/a.ts");
		expect(stripAnsi(lines.join("\n"))).toContain("+1 -1");
		expect(text).not.toContain("-old");
		expect(text).not.toContain("+new");
		expect(text).not.toContain("updated");
	});
	test("user row paints a three-line full-width band without an arrow", () => {
		const lines = renderTranscriptRow(
			row({ kind: "user", content: "hello" }),
			W,
			theme,
		);
		expect(lines).toHaveLength(4);
		// First line is the full-width turn-boundary rule; the remaining three are
		// the user band (accent bar + text + accent bar).
		expect(stripAnsi(lines[0]!)).toBe("─".repeat(W));
		expect(lines.slice(1).every((line) => line.includes("48;"))).toBe(true);
		// A left accent bar (▌) now leads every user band line so the message pops
		// on dark themes; the accent + text still fill exactly W columns.
		expect(lines.slice(1).map(stripAnsi)).toEqual([
			`\u258c${" ".repeat(W - 1)}`,
			`\u258chello${" ".repeat(W - 1 - "hello".length)}`,
			`\u258c${" ".repeat(W - 1)}`,
		]);
		for (const l of lines.slice(1)) expect(stripAnsi(l).length).toBe(W);
	});
	test("user row wraps long content to width", () => {
		const lines = renderTranscriptRow(
			row({ kind: "user", content: "x".repeat(200) }),
			W,
			theme,
		);
		expect(lines.length).toBeGreaterThan(1);
		for (const l of lines) expect(stripAnsi(l).length).toBeLessThanOrEqual(W);
	});
	test("steered user row leads with ↳ and a status dot on the band", () => {
		const lines = renderTranscriptRow(
			row({ kind: "user", content: "interrupt now\nsecond line", steered: true }),
			W,
			theme,
		).map(stripAnsi);
		const text = lines.join("\n");
		expect(text).toContain("↳");
		expect(text).toContain("•");
		// The lead appears once, on the first line; the band stays full-width.
		expect(text.split("↳")).toHaveLength(2);
		expect(text).toContain("second line");
		// First line is the turn-boundary rule; the rest are the user band.
		expect(lines[0]).toBe("─".repeat(W));
		// Every band line is either the accent-only band (▌ + padding) or carries
		// the lead / a content line; the accent bar leads all of them.
		expect(
			lines.slice(1).every(
				(line) =>
					line.replace(/\u258c/g, "").trim().length === 0 ||
					line.includes("↳") ||
					line.includes("interrupt") ||
					line.includes("second line"),
			),
		).toBe(true);
		expect(lines.slice(1).every((line) => line.startsWith("\u258c"))).toBe(true);
	});
	test("plain user row keeps no arrow", () => {
		const lines = renderTranscriptRow(
			row({ kind: "user", content: "hello" }),
			W,
			theme,
		).map(stripAnsi);
		expect(lines.join("\n")).not.toContain("↳");
		expect(lines.join("\n")).not.toContain("•");
	});
});

describe("compact activity timeline", () => {
	const W = 80;
	const theme = getTheme("graphite");
	const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
	const trow = (o: Partial<TranscriptRow>): TranscriptRow => ({
		id: "t",
		revision: 0,
		kind: "tool",
		content: "",
		status: "complete",
		...o,
	});

	test("activityKind classifies tools into semantic buckets", () => {
		expect(activityKind("Edit")).toBe("edit");
		expect(activityKind("Write")).toBe("edit");
		expect(activityKind("Read")).toBe("read");
		expect(activityKind("Grep")).toBe("search");
		expect(activityKind("WebSearch")).toBe("search");
		expect(activityKind("Test")).toBe("verify");
		expect(activityKind("Bash")).toBe("command");
	});

	test("parseDiffCounts counts +/- lines, ignoring file/hunk headers", () => {
		expect(parseDiffCounts("-a\n+b\n+c")).toEqual({ add: 2, del: 1 });
		expect(parseDiffCounts("--- a\n+++ b\n@@\n+x")).toEqual({ add: 1, del: 0 });
		expect(parseDiffCounts(undefined)).toEqual({ add: 0, del: 0 });
	});

	test("semantic live activity renders one expandable row with accumulated counters", () => {
		const lines = renderTranscriptRow(row({
			kind: "tool",
			id: "activity-tool-r1",
			status: "live",
			activityPhase: "inspect",
			activityTitle: `${inspectVerb()} Wire runtime`,
			collapsed: true,
			group: [
				{ name: "Read", status: "complete", preview: "src/wire.ts" },
				{ name: "Read", status: "complete", preview: "src/peer.ts" },
				{ name: "Grep", status: "live", preview: "pending" },
			],
		}), 80, theme).map(stripAnsi);
		expect(lines[0]).toContain(`${inspectVerb()} Wire runtime ▸`);
		expect(lines[1]).toContain("2 files read · 1 search");
	});

	test("expanded edit activity renders each member's +/- change card", () => {
		const lines = renderTranscriptRow(row({
			kind: "tool",
			id: "activity-tool-e1",
			status: "complete",
			activityPhase: "edit",
			activityTitle: "Edited src/a.ts",
			collapsed: false,
			group: [
				{ name: "Edit", status: "complete", preview: "src/a.ts", diff: "-b\n+c" },
				{ name: "Read", status: "complete", preview: "src/b.ts" },
			],
		}), 80, theme);
		const joined = lines.map(stripAnsi).join("\n");
		expect(joined).toContain("├─ Edit src/a.ts");
		expect(joined).toContain("+c");
		expect(joined).toContain("-b");
		expect(lines.join("")).toContain(colorToAnsi(theme.toolDiffAdded!));
	});

	test("groupCountsLine aggregates reads/searches/git checks", () => {
		const line = groupCountsLine([
			{ name: "Read", status: "complete" },
			{ name: "Read", status: "complete" },
			{ name: "Grep", status: "complete" },
			{ name: "Bash", preview: "git status", status: "complete" },
		]);
		expect(line).toBe("2 files read · 1 search · 1 git check");
	});

	test("individual edit shows +X -Y with additions green / deletions red", () => {
		const lines = renderTranscriptRow(
			trow({ name: "Edit", preview: "src/tui2/view.ts", diff: "-a\n+b\n+c\n+d" }),
			W,
			theme,
		);
		const joined = lines.join("\n");
		// The default timeline has no full-width tool card; only the live shell
		// command rail owns that band. The head stays at the first row.
		expect(stripAnsi(lines[0]!)).toContain("Edit");
		expect(stripAnsi(lines[0]!)).toContain("src/tui2/view.ts");
		expect(stripAnsi(joined)).toContain("+b");
		expect(stripAnsi(joined)).toContain("-a");
		// additions painted in the diff-added token, deletions in the removed token.
		expect(joined).toContain(colorToAnsi(theme.toolDiffAdded!));
		expect(joined).toContain(colorToAnsi(theme.toolDiffRemoved!));
	});

	test("edit activity summary paints +N green / −N red like the edit head", () => {
		const lines = renderTranscriptRow(row({
			kind: "tool",
			id: "activity-tool-e2",
			status: "complete",
			activityPhase: "edit",
			activityTitle: "Edited files",
			group: [
				{ name: "Edit", status: "complete", preview: "src/a.ts", diff: "-x\n+y\n+z" },
				{ name: "Edit", status: "complete", preview: "src/b.ts", diff: "-w" },
			],
			activityDetails: [
				{ id: "a", name: "Edit", preview: "src/a.ts", status: "complete", content: "", diff: "-x\n+y\n+z" },
				{ id: "b", name: "Edit", preview: "src/b.ts", status: "complete", content: "", diff: "-w" },
			],
		}), 80, theme);
		const summary = lines.find((l) => stripAnsi(l).includes("2 files changed"));
		expect(summary).toBeDefined();
		expect(stripAnsi(summary!)).toContain("2 files changed · +2 · −2");
		// +3 painted in the added tone, −2 in the removed tone.
		expect(summary!).toContain(colorToAnsi(theme.toolOk));
		expect(summary!).toContain(colorToAnsi(theme.toolError));
	});

	test("failed tool stays prominent with a concise reason, not a stack dump", () => {
		const lines = renderTranscriptRow(
			trow({
				name: "Edit",
				preview: "src/tui2/view.ts",
				status: "error",
				content: "Could not find exact text\n  at frame 1\n  at frame 2",
			}),
			W,
			theme,
		);
		const text = lines.map(stripAnsi).join("\n");
		// ✗ marker + error tone convey failure; the output stays muted body lines
		// (no full-width error band).
		expect(text).toContain("✗");
		expect(text).toContain("Could not find exact text");
		// The failure body is shown (stack frames included) but muted, not a band.
		expect(text).toContain("at frame 1");
	});

	test("command WARNING lines stay yellow with plain or ANSI-colored output", () => {
		for (const status of ["complete", "error"] as const) {
			for (const prefix of ["▲ [WARNING]", "\x1b[33m▲ [WARNING]\x1b[0m", "Warning:"]) {
				const lines = renderTranscriptRow(
					trow({ name: "Bash", preview: "wrangler deploy", status, collapsed: false,
						content: `${prefix} A fetch request failed, likely due to a connectivity issue.\nno warning here` }),
					120, theme,
				);
				const warning = lines.find((line) => line.includes("A fetch request failed"))!;
				expect(warning).toContain(colorToAnsi("ansi:yellow"));
				expect(stripAnsi(warning)).not.toContain("[33m");
				expect(lines.find((line) => line.includes("no warning here"))).not.toContain(colorToAnsi("ansi:yellow"));
			}
		}
	});

	test("successful raw command output is collapsed by default", () => {
		const lines = renderTranscriptRow(
			trow({
				name: "Bash",
				preview: "python3 kie_ai_client.py",
				content: '{\n  "code": 200,\n  "msg": "success"\n}',
			}),
			W,
			theme,
		);
		const text = lines.map(stripAnsi).join("\n");
		expect(text).toContain("Run");
		expect(text).toContain("python3 kie_ai_client.py");
		// Short output (< preview cap) shows as a tail preview.
		expect(text).toContain("code");
		expect(text).toContain("success");
	});

	test("test result shows N passed in the ok colour", () => {
		const lines = renderTranscriptRow(
			trow({ name: "Test", preview: "resume.test.ts", content: "8 passed" }),
			W,
			theme,
		);
		expect(stripAnsi(lines.join("\n"))).toContain("test");
		expect(stripAnsi(lines.join("\n"))).toContain("8 passed");
		expect(lines.join("\n")).toContain(colorToAnsi(theme.toolOk));
	});

	test("default tool timeline has no full-width state band", () => {
		// Ctrl+B owns generic tool detail. The only always-on band is the live
		// Bash command rail, so regular timeline rows remain easy to scan.
		const bgOf = (r: Partial<TranscriptRow>) =>
			renderTranscriptRow(trow(r), W, theme)
				.join("\n")
				.match(/48;2;\d+;\d+;\d+/)?.[0];
		expect(bgOf({ name: "Read", preview: "a.ts", status: "live" })).toBeUndefined();
		expect(bgOf({ name: "Read", preview: "a.ts", status: "complete" })).toBeUndefined();
		expect(bgOf({ name: "Bash", preview: "ls", status: "error", content: "boom" })).toBeUndefined();
	});

	test("session total remains available alongside per-edit stats", () => {
		// Per-operation counter (on the edit row) and the session-level counter
		// (renderSessionDiff) coexist — the refactor keeps both.
		const edit = renderTranscriptRow(
			trow({ name: "Edit", preview: "a.ts", diff: "-x\n+y\n+z" }),
			W,
			theme,
		);
		expect(stripAnsi(edit.join("\n"))).toContain("+y");
		expect(stripAnsi(edit.join("\n"))).toContain("-x");
		const total = renderSessionDiff({ add: 132, del: 24 }, W, theme).map(stripAnsi).join("\n");
		expect(total).toContain("+132 -24  lines this session");
	});

	test("narrow terminal keeps the timeline row intact (no crash, fits width)", () => {
		const lines = renderTranscriptRow(
			trow({ name: "Edit", preview: "src/tui2/view.ts", diff: "-a\n+b" }),
			28,
			theme,
		);
		expect(lines.length).toBeGreaterThan(0);
		for (const l of lines) expect(stripAnsi(l).length).toBeLessThanOrEqual(28);
		expect(stripAnsi(lines.join("\n"))).toContain("Edit");
	});
});

// Tool-transcript grammar guards. These pin the conversation presentation: a
// quiet `● Label target` action line, capitalised display names, unnumbered
// +/− diff lines, and semantic text/accent tokens. The dedicated live Bash
// rail, not ordinary transcript rows, owns the persistent colour band.
describe("tool transcript presentation", () => {
	const theme = getTheme("graphite");
	const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
	const trow = (o: Partial<TranscriptRow>): TranscriptRow => ({
		id: "t", revision: 0, kind: "tool", content: "", status: "complete", ...o,
	});

	const joined = (r: Partial<TranscriptRow>, w = 60) =>
		renderTranscriptRow(trow(r), w, theme).join("\n");
	const plain = (r: Partial<TranscriptRow>, w = 60) => stripAnsi(joined(r, w));

	test("tool head is `● Label target`: a quiet bullet then the Studio display name", () => {
		// Conversation grammar: `● Read <path>` — a state marker,
		// a capitalised display Label, then the target. No verb-first lowercase head.
		expect(plain({ name: "Read", preview: "a.ts" })).toContain("● Read a.ts");
		expect(plain({ name: "Read", preview: "a.ts" })).not.toContain("read a.ts");
	});

	test("bash renders the `Run` display label + command, not a shell prompt", () => {
		expect(plain({ name: "Bash", preview: "bun test" })).toContain("Run bun test");
		expect(plain({ name: "Bash", preview: "bun test" })).not.toContain("$ bun test");
	});

	test("verb is the TEXT tone (#d4d4d4), target is the accent tone (#8abeb7)", () => {
		const raw = joined({ name: "Read", preview: "a.ts" });
		expect(raw).toContain("38;2;212;212;212"); // verb text tone
		expect(raw).toContain("38;2;130;200;190"); // target accent tone (teal)
	});

	test("grep/search renders the `Search` display label + pattern", () => {
		expect(plain({ name: "Grep", preview: "ActivitySegment" })).toContain("Search ActivitySegment");
		expect(plain({ name: "Grep", preview: "ActivitySegment" })).not.toContain("/ActivitySegment/");
	});

	test("theme exposes the Studio semantic tokens", () => {
		expect(theme.toolTitle).toBe("rgb(212,212,212)"); // primary text #d4d4d4
		expect(theme.toolTarget).toBe("rgb(130,200,190)"); // teal target accent
		expect(theme.toolMeta).toBe("rgb(170,170,170)"); // muted #808080
		expect(theme.toolDiffAdded).toBe("rgb(113,214,154)"); // #71d69a studio ile ayni
		expect(theme.toolDiffRemoved).toBe("rgb(255,255,255)"); // #ffffff beyaz diff
	});

	test("tool rows use semantic foreground colours without a state-tinted band", () => {
		const bg = (r: Partial<TranscriptRow>) => joined(r).match(/48;2;\d+;\d+;\d+/)?.[0];
		expect(bg({ name: "Read", preview: "a.ts", status: "live" })).toBeUndefined();
		expect(bg({ name: "Read", preview: "a.ts", status: "complete" })).toBeUndefined();
		expect(bg({ name: "Bash", preview: "x", status: "error", content: "boom" })).toBeUndefined();
		expect(joined({ name: "Read", preview: "a.ts" })).toContain(colorToAnsi(theme.toolTarget!));
	});

	test("tool head has no surrounding band or empty padding rows", () => {
		const lines = renderTranscriptRow(trow({ name: "Read", preview: "a.ts" }), 60, theme);
		expect(lines).toHaveLength(1);
		expect(stripAnsi(lines[0]!)).toContain("Read a.ts");
		expect(lines[0]!).not.toContain("48;2;");
	});

	test("diff renders as unnumbered +/− lines with the added/removed FG tones", () => {
		const lines = renderTranscriptRow(
			trow({ name: "Edit", preview: "a.ts", diff: "-const a = 1\n+const a = 2", content: "", status: "complete" }),
			60, theme,
		);
		const text = stripAnsi(lines.join("\n"));
		expect(text).toContain("-const a = 1");
		expect(text).toContain("+const a = 2");
		expect(text).not.toContain("-1 const a = 1"); // no line-number gutter
		expect(text).not.toContain("└"); // no tree gutter
		// diff lines carry the added/removed FG tones: studio ile ayni yesil, kirmizi beyaz.
		const raw = lines.join("\n");
		expect(raw).toContain("38;2;113;214;154"); // added #71d69a studio yesil
		expect(raw).toContain("38;2;255;255;255"); // removed beyaz
	});

	test("diff rows render flat: no reverse-video on the changed span", () => {
		const joinedDiff = renderTranscriptRow(
			trow({ name: "Edit", preview: "a.ts", diff: "-const n = 41\n+const n = 42", content: "", status: "complete" }),
			60, theme,
		).join("\n");
		// Diff rows render flat, no reverse-video span on the changed part.
		expect(joinedDiff).not.toContain("\x1b[7m");
		expect(joinedDiff).not.toContain("\x1b[27m");
		const p = joinedDiff.replace(/\x1b\[[0-9;]*m/g, "");
		expect(p).toContain("const n = 41");
		expect(p).toContain("const n = 42");
	});

	test("output block: one blank separator line between head and body", () => {
		const lines = renderTranscriptRow(
			trow({ name: "Bash", preview: "echo hi", content: "hi\nthere", status: "complete", collapsed: false }),
			60, theme,
		).map((l) => stripAnsi(l));
		// [0]=`● Run echo hi` head, [1]=BLANK separator, [2]=first body.
		const headIdx = lines.findIndex((l) => l.includes("Run echo hi"));
		expect(headIdx).toBeGreaterThanOrEqual(0);
		expect(lines[headIdx + 1]!.trim()).toBe(""); // blank separator
		expect(lines[headIdx + 2]!).toContain("hi");
		// Edit diffs must NOT get the separator (diff renders flush to head).
		const edit = renderTranscriptRow(
			trow({ name: "Edit", preview: "a.ts", diff: "-a\n+b", content: "", status: "complete" }),
			60, theme,
		).map((l) => stripAnsi(l));
		const eHead = edit.findIndex((l) => l.includes("Edit a.ts"));
		expect(edit[eHead + 1]!).toContain("-a"); // diff flush, no blank
	});

	test("long-output hint uses ASCII dots + SVELKA's real key", () => {
		const long = Array.from({ length: 30 }, (_, i) => `L${i + 1}`).join("\n");
		const text = stripAnsi(
			renderTranscriptRow(trow({ name: "Bash", preview: "x", content: long, collapsed: true }), 72, theme).join("\n"),
		);
		expect(text).toContain("... ("); // ASCII dots
		expect(text).toContain("lines, ctrl+o to expand)"); // SVELKA's real key
	});

	test("completed Bash command surfaces output line count in metadata", () => {
		const long = Array.from({ length: 15 }, (_, i) => `line ${i + 1}`).join("\n");
		const lines = renderTranscriptRow(
			row({ kind: "tool", name: "Bash", preview: "git status", content: long, status: "complete", durationMs: 450 }),
			80,
			theme,
		);
		const joined = stripAnsi(lines.join("\n"));
		expect(joined).toContain("15 lines");
		expect(joined).toContain("450ms");
	});

	test("fenced code syntax highlighting keeps the hljs scope tones", () => {
		const rows = renderStreamedMarkdown(
			"```typescript\n// c\nconst n: number = 42;\n```",
			theme,
		).join("\n");
		expect(rows).toContain("38;2;106;153;85"); // comment #6A9955
		expect(rows).toContain("38;2;86;156;214"); // keyword #569CD6 (const)
		expect(rows).toContain("38;2;78;201;176"); // type #4EC9B0 (number)
		expect(rows).toContain("38;2;181;206;168"); // number #B5CEA8 (42)
		expect(rows).toContain("\x1b[39m");
	});

	test("edit diff renders by default (the diff IS the edit result)", () => {
		const lines = renderTranscriptRow(
			trow({ name: "Edit", preview: "a.ts", diff: "-x\n+y", content: "updated", status: "complete" }),
			60, theme,
		);
		const text = lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, "")).join("\n");
		expect(text).toContain("-x");
		expect(text).toContain("+y");
		expect(text).not.toContain("updated"); // generic content never replaces the diff
	});
});

describe("multi-agent diff-ownership rendering", () => {
	const W = 80;
	const theme = getTheme("graphite");
	const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
	const h = (startLine: number, label?: string, endLine = startLine): RawHunk => ({
		startLine,
		endLine,
		additions: 1,
		deletions: 0,
		label,
	});
	const trow = (o: Partial<TranscriptRow>): TranscriptRow => ({
		id: "t",
		revision: 0,
		kind: "tool",
		content: "",
		status: "complete",
		...o,
	});

	test("8. compact collapsed summary shows N mine · M peer hunks", () => {
		const mine = classifyOwnership("x.ts", [h(10, "a"), h(20, "b")], { state: "mine" });
		const peer = classifyOwnership("x.ts", [h(30, "c")], { state: "peer", holder: "tui-ui" });
		const summary = { ...mine, peers: peer.peers, lock: { state: "mine" as const } };
		const line = stripAnsi(ownershipCountsLine(summary, theme));
		expect(line).toContain("2 mine");
		expect(line).toContain("1 peer hunk");
		// a peer hunk present but no overlap → explicitly NOT a conflict.
		expect(line).toContain("no target conflict");
	});

	test("9. expanded tree groups MINE and PEER·id with labels", () => {
		const mine = classifyOwnership("x.ts", [h(10, "renderSessionPicker")], { state: "mine" });
		const peer = classifyOwnership("x.ts", [h(20, "renderTranscriptRow")], {
			state: "peer",
			holder: "tui-ui",
		});
		const summary = { ...mine, peers: peer.peers, lock: { state: "mine" as const } };
		const text = renderOwnershipTree(summary, W, theme).map(stripAnsi).join("\n");
		expect(text).toContain("MINE");
		expect(text).toContain("renderSessionPicker");
		expect(text).toContain("PEER · tui-ui");
		expect(text).toContain("renderTranscriptRow");
	});

	test("peer accent differs from mine accent (distinct semantic colour)", () => {
		const mine = classifyOwnership("x.ts", [h(10, "a")], { state: "mine" });
		const peer = classifyOwnership("x.ts", [h(20, "b")], { state: "peer", holder: "p" });
		const summary = { ...mine, peers: peer.peers, lock: { state: "mine" as const } };
		const raw = renderOwnershipTree(summary, W, theme).join("\n");
		expect(raw).toContain(colorToAnsi(theme.toolOk)); // MINE
		expect(raw).toContain(colorToAnsi(theme.goal ?? theme.header)); // PEER
	});

	test("10. edit row still shows +X -Y with the ownership line beneath", () => {
		const mine = classifyOwnership("src/tui2/view.ts", [h(10, "a")], { state: "mine" });
		const peer = classifyOwnership("src/tui2/view.ts", [h(20, "b")], {
			state: "peer",
			holder: "tui-ui",
		});
		const summary = { ...mine, peers: peer.peers, lock: { state: "mine" as const } };
		const lines = renderTranscriptRow(
			trow({
				name: "Edit",
				preview: "src/tui2/view.ts",
				diff: "-a\n+b\n+c",
				ownership: summary,
				collapsed: true,
			}),
			W,
			theme,
		);
		expect(stripAnsi(lines.join("\n"))).toContain("Edit");
		expect(stripAnsi(lines.join("\n"))).toContain("+2 -1");
		expect(stripAnsi(lines.join("\n"))).toContain("1 mine");
		expect(stripAnsi(lines.join("\n"))).toContain("1 peer hunk");
	});

	test("target-region conflict is prominent on the ownership header", () => {
		const s = classifyOwnership(
			"x.ts",
			[{ startLine: 100, endLine: 200, additions: 3, deletions: 0, label: "renderTranscriptRow" }],
			{ state: "peer", holder: "tui-ui" },
			{ startLine: 150, endLine: 160 },
		);
		const text = renderOwnershipBlock(s, W, theme, { collapsed: true }).map(stripAnsi).join("\n");
		expect(text).toContain("conflict");
		expect(text).toContain("renderTranscriptRow");
		expect(text).toContain("tui-ui");
	});

	test("non-overlapping peer hunk does NOT read as blocked", () => {
		const s = classifyOwnership(
			"x.ts",
			[{ startLine: 100, endLine: 120, additions: 3, deletions: 0, label: "renderTranscriptRow" }],
			{ state: "peer", holder: "tui-ui" },
			{ startLine: 800, endLine: 820 },
		);
		const lines = renderOwnershipBlock(s, W, theme, { collapsed: true }).map(stripAnsi);
		const text = lines.join("\n");
		// The header must NOT carry the conflict badge, and the counts line states
		// "no target conflict" — the file has peer work but the region is safe.
		expect(lines[0]).not.toContain("conflict");
		expect(text).toContain("no target conflict");
		expect(text).toContain("peer hunk");
		expect(text).not.toContain("owned by peer"); // no blocking reason line
	});

	test("6/unknown fallback renders ownership unknown, never MINE/PEER", () => {
		const s = classifyOwnership("x.ts", [h(10), h(20)], { state: "free" });
		const text = stripAnsi(ownershipCountsLine(s, theme));
		expect(text).toContain("ownership unknown");
		expect(text).not.toContain("mine");
		expect(text).not.toMatch(/peer hunk/);
	});

	test("lock states: free / mine / peer-held are surfaced compactly", () => {
		const free = classifyOwnership("x.ts", [h(10, "a")], { state: "free" });
		expect(stripAnsi(ownershipCountsLine(free, theme))).toContain("lock free");
		const mine = classifyOwnership("x.ts", [h(10, "a")], { state: "mine" });
		expect(stripAnsi(ownershipCountsLine(mine, theme))).toContain("lock: mine");
		const peer = classifyOwnership("x.ts", [h(10, "a")], { state: "peer", holder: "tui-ui" });
		expect(stripAnsi(ownershipCountsLine(peer, theme))).toContain("lock: tui-ui");
	});

	test("11. session diff total remains intact; ownership tail is additive", () => {
		// No ownership arg → byte-identical to the classic footer.
		const plain = renderSessionDiff({ add: 132, del: 24 }, W, theme);
		expect(stripAnsi(plain.join("\n"))).toContain("+132 -24  lines this session");
		// With ownership → total preserved, tally appended.
		const withOwn = renderSessionDiff({ add: 132, del: 24 }, W, theme, { mine: 4, peers: 3 });
		const t = stripAnsi(withOwn.join("\n"));
		expect(t).toContain("+132 -24  lines this session");
		expect(t).toContain("4 mine");
		expect(t).toContain("3 peer hunks");
	});

	test("session footer drops the ownership tail rather than overflow a narrow row", () => {
		const narrow = renderSessionDiff({ add: 132, del: 24 }, 30, theme, { mine: 4, peers: 3 });
		const t = stripAnsi(narrow.join("\n"));
		expect(t).toContain("lines this session"); // total always kept
		for (const l of narrow) expect(stripAnsi(l).length).toBeLessThanOrEqual(30);
	});

	test("12. narrow terminal ownership block does not catastrophically wrap", () => {
		const mine = classifyOwnership("src/tui2/view.ts", [h(10, "renderSessionPicker")], {
			state: "mine",
		});
		const peer = classifyOwnership("src/tui2/view.ts", [h(20, "renderTranscriptRow")], {
			state: "peer",
			holder: "tui-ui",
		});
		const summary = { ...mine, peers: peer.peers, lock: { state: "mine" as const } };
		const lines = renderOwnershipBlock(summary, 28, theme, { collapsed: false });
		expect(lines.length).toBeGreaterThan(0);
		for (const l of lines) expect(stripAnsi(l).length).toBeLessThanOrEqual(28);
		expect(stripAnsi(lines.join("\n"))).toContain("MINE");
	});
});

describe("groupExplorationRows", () => {
	const tool = (name: string, preview = "", status: TranscriptRow["status"] = "complete"): TranscriptRow =>
		row({
			kind: "tool",
			name,
			preview,
			content: "result",
			status,
		});

	test("single exploration tool stays ungrouped", () => {
		const rows = [tool("Read", "a.ts")];
		expect(groupExplorationRows(rows)).toEqual(rows);
	});

	test("consecutive Read/LS/Grep/Glob collapse into one group card", () => {
		const rows = [tool("Read", "a.ts"), tool("Read", "b.ts"), tool("Grep", "foo")];
		const grouped = groupExplorationRows(rows);
		expect(grouped).toHaveLength(1);
		const g = grouped[0]!;
		expect(g.kind).toBe("tool");
		expect(g.name).toBe("Explored");
		expect(g.group).toHaveLength(3);
		expect(g.group!.map((e) => e.name)).toEqual(["Read", "Read", "Grep"]);
		expect(g.group!.map((e) => e.preview)).toEqual(["a.ts", "b.ts", "foo"]);
	});

	test("all-Grep/Glob group is labelled Searched", () => {
		const grouped = groupExplorationRows([tool("Grep", "x"), tool("Glob", "*.ts")]);
		expect(grouped[0]!.name).toBe("Searched");
	});

	test("all-Read group is labelled Read", () => {
		const grouped = groupExplorationRows([tool("Read", "a.ts"), tool("Read", "b.ts")]);
		expect(grouped[0]!.name).toBe("Read");
	});

	test("group status is live while any member runs, error if any failed", () => {
		const live = groupExplorationRows([tool("Read", "a.ts", "live"), tool("Read", "b.ts")]);
		expect(live[0]!.status).toBe("live");
		const err = groupExplorationRows([tool("Read", "a.ts", "error"), tool("Read", "b.ts")]);
		expect(err[0]!.status).toBe("error");
	});

	test("consecutive tools of any kind collapse into one group", () => {
		const rows = [tool("Read", "a.ts"), tool("Bash", "ls"), tool("Read", "b.ts")];
		const grouped = groupExplorationRows(rows);
		expect(grouped).toHaveLength(1);
		const g = grouped[0]!;
		expect(g.kind).toBe("tool");
		expect(g.name).toBe("Tools");
		expect(g.group).toHaveLength(3);
		expect(g.group!.map((e) => e.name)).toEqual(["Read", "Bash", "Read"]);
	});

	test("consecutive Bash calls collapse under Ran", () => {
		const grouped = groupExplorationRows([tool("Bash", "cargo build"), tool("Bash", "cargo test")]);
		expect(grouped).toHaveLength(1);
		expect(grouped[0]!.name).toBe("Ran");
		expect(grouped[0]!.group!.map((e) => e.name)).toEqual(["Bash", "Bash"]);
		expect(grouped[0]!.group!.map((e) => e.preview)).toEqual(["cargo build", "cargo test"]);
	});

	test("consecutive edit tools collapse under Edited", () => {
		const grouped = groupExplorationRows([tool("Edit", "a.ts"), tool("Write", "b.ts")]);
		expect(grouped).toHaveLength(1);
		expect(grouped[0]!.name).toBe("Edited");
		expect(grouped[0]!.group!.map((e) => e.name)).toEqual(["Edit", "Write"]);
	});

	test("a genuinely mixed run stays under Tools", () => {
		const grouped = groupExplorationRows([tool("Bash", "ls"), tool("Edit", "a.ts")]);
		expect(grouped).toHaveLength(1);
		expect(grouped[0]!.name).toBe("Tools");
	});

	test("assistant text between tools breaks the run", () => {
		const rows = [
			tool("Bash", "ls"),
			{ kind: "assistant" as const, content: "done", id: "a1", revision: 0, status: "complete" as const },
			tool("Bash", "pwd"),
		];
		const grouped = groupExplorationRows(rows);
		expect(grouped).toHaveLength(3);
		expect(grouped[0]!.group).toBeUndefined();
		expect(grouped[2]!.group).toBeUndefined();
	});

	test("Plan keeps its standalone checklist card", () => {
		const plan = row({
			kind: "tool",
			name: "Plan",
			preview: "Fix the parity gap",
			content: "result",
			status: "complete",
			planItems: [{ text: "Fix the terminal", status: "in_progress" }],
		});
		const grouped = groupExplorationRows([plan, tool("Bash", "ls"), tool("Bash", "pwd")]);
		expect(grouped).toHaveLength(2);
		expect(grouped[0]!.name).toBe("Plan");
		expect(grouped[0]!.planItems).toHaveLength(1);
		expect(grouped[1]!.name).toBe("Ran");
		expect(grouped[1]!.group).toHaveLength(2);
	});

	test("delegation tools group under Agents", () => {
		const grouped = groupExplorationRows([tool("Agent", "explore"), tool("Zeus", "plan")]);
		expect(grouped).toHaveLength(1);
		expect(grouped[0]!.name).toBe("Agents");
	});

	test("external Zeus MCP calls stay visible instead of collapsing under Ran", () => {
		const grouped = groupExplorationRows([
			tool("ToolSearch", "agent"),
			tool("mcp__zeus__zeus_run", "task: inspect the repo"),
			tool("mcp__zeus__zeus_status", "run_id: z-1"),
		]);
		expect(grouped).toHaveLength(3);
		expect(grouped.map((item) => item.name)).toEqual([
			"ToolSearch",
			"mcp__zeus__zeus_run",
			"mcp__zeus__zeus_status",
		]);
	});

	test("external Zeus MCP call keeps its bolt identity in the timeline", () => {
		const lines = renderTranscriptRow(
			tool("mcp__zeus__zeus_run", "task: inspect the repo"),
			W,
			theme,
		).map(stripAnsi);
		expect(lines.join("\n")).toContain("⚡ Zeus run");
		expect(lines.join("\n")).not.toContain("zeus.zeus_run");
	});

	test("grouped discovery collapses to a summary + counts line by default", () => {
		const grouped = groupExplorationRows([
			tool("Read", "a.ts"),
			tool("Read", "b.ts"),
			tool("Read", "c.ts"),
			tool("Read", "d.ts"),
		]);
		const lines = renderTranscriptRow(grouped[0]!, W, theme).map(stripAnsi);
		// Default (collapsed): one activity summary + the aggregated counts line,
		// no individual entries, no tree branches.
		expect(lines[0]).toContain("●");
		expect(lines[0]).toContain("Reading files");
		expect(lines[0]).toContain("▸");
		expect(lines[1]).toContain("4 files read");
		expect(lines.join("\n")).not.toContain("a.ts");
		expect(lines.join("\n")).not.toContain("├─");
	});

	test("expanded group reveals the individual read/search entries as a tree", () => {
		const grouped = groupExplorationRows([tool("Read", "a.ts"), tool("Read", "b.ts")]);
		const expanded = { ...grouped[0]!, collapsed: false };
		const lines = renderTranscriptRow(expanded, W, theme).map(stripAnsi);
		expect(lines[0]).toContain("Reading files");
		expect(lines[0]).toContain("▾");
		expect(lines[1]).toContain("2 files read");
		expect(lines.join("\n")).toContain("├─ Read a.ts");
		expect(lines.join("\n")).toContain("└─ Read b.ts");
	});

	test("grouped read/search summary counts each family", () => {
		const grouped = groupExplorationRows([
			tool("Read", "a.ts"),
			tool("Read", "b.ts"),
			tool("Grep", "foo"),
			tool("Glob", "*.ts"),
		]);
		const lines = renderTranscriptRow(grouped[0]!, W, theme).map(stripAnsi);
		expect(lines.join("\n")).toContain("2 files read");
		expect(lines.join("\n")).toContain("2 searches");
	});
});

describe("attachment cards", () => {
	test("composer cards fit narrow terminals and shorten private paths", () => {
		const lines = renderAttachmentCards(
			[
				{
					kind: "video",
					name: "long-reference-clip.mp4",
					mediaType: "video/mp4",
					path: "/Users/macmini/Desktop/References/long-reference-clip.mp4",
					sizeBytes: 4_404_019,
					width: 1920,
					height: 1080,
					durationSec: 12,
					codec: "h264",
					container: "mp4",
				},
			],
			40,
			theme,
		).map(stripAnsi);
		expect(lines.join("\n")).toContain("Video #1");
		expect(lines.join("\n")).toContain("Duration: 12s");
		expect(lines.join("\n")).toContain("Path: /Users/…/long-reference-clip.m");
		expect(lines.every((line) => line.length <= 40)).toBe(true);
	});
});

describe("session panel selection", () => {
	test("filtering resolves selection against the visible sessions, never the raw list", () => {
		const panel = {
			sessions: [
				{ id: "alpha", seq: 1, mtimeMs: 1, firstUserLine: "first task" },
				{ id: "beta", seq: 2, mtimeMs: 2, firstUserLine: "target task" },
				{ id: "gamma", seq: 3, mtimeMs: 3, firstUserLine: "third task" },
			],
			index: 0,
			filter: "target",
			filtering: false,
			confirmDelete: null,
			detail: null,
			detailLoading: null,
		};
		expect(filteredSessionPanelItems(panel).map((session) => session.id)).toEqual([
			"beta",
		]);
		expect(selectedSessionPanelItem(panel)?.id).toBe("beta");
	});
});

describe("theme parity", () => {
	test("every theme renders a full frame without throwing", () => {
		const names = themeNames();
		expect(names.length).toBeGreaterThanOrEqual(19);
		for (const name of names) {
			const t = getTheme(name);
			const state: import("./view.ts").ViewState = {
				rows: [
					{ kind: "user", content: "hello", id: "u1", revision: 0, status: "complete" },
					{ kind: "assistant", content: "**bold** and `code`", id: "a1", revision: 0, status: "complete" },
					{ kind: "tool", name: "Bash", content: "ls", id: "t1", revision: 0, status: "complete" },
				],
				hiddenRows: 0,
				input: "> ",
				cursor: 2,
				busy: true,
				busyElapsedMs: 500,
				themeName: name,
				modelName: "deepseek/deepseek-chat",
				cwd: "/tmp",
			};
			const lines = renderView(state, { width: 60, height: 20, theme: t });
			expect(lines.length).toBeGreaterThan(0);
			// Every theme must emit ANSI colour (not a plain uncoloured frame).
			expect(lines.join("\n")).toContain("\x1b[");
		}
	});
	test("onLayout reports maxScroll 0 when the transcript fits the viewport", () => {
		let reported: number | null = null;
		const state: import("./view.ts").ViewState = {
			rows: [{ kind: "user", content: "hi", id: "u1", revision: 0, status: "complete" }],
			hiddenRows: 0,
			input: "> ",
			cursor: 2,
			busy: false,
			busyElapsedMs: 0,
			themeName: "graphite",
			modelName: "m",
			cwd: "/tmp",
		};
		renderView(state, {
			width: 60,
			height: 40,
			theme,
			onLayout: ({ maxScroll }) => {
				reported = maxScroll;
			},
		});
		expect(reported as number | null).toBe(0);
	});
	catTest("idle kitty appears when the model is idle over a short transcript", () => {
		const state: import("./view.ts").ViewState = {
			rows: [{ kind: "user", content: "hello", id: "u1", revision: 0, status: "complete" }],
			hiddenRows: 0,
			input: "> ",
			cursor: 2,
			busy: false,
			busyElapsedMs: 0,
			themeName: "amethyst",
			modelName: "m",
			cwd: "/tmp",
			animationTimeMs: 45_000,
		};
		const lines = renderView(state, { width: 60, height: 40, theme: getTheme("amethyst")! });
		const frame = lines.join("\n");
		// The pixel body remains recognizable in every mood,
		// so the idle-kitty placement is asserted deterministically.
		expect(frame).toContain("▟█████▙");
	});
	test("idle kitty is suppressed while the model is busy", () => {
		const state: import("./view.ts").ViewState = {
			rows: [{ kind: "user", content: "hello", id: "u1", revision: 0, status: "complete" }],
			hiddenRows: 0,
			input: "> ",
			cursor: 2,
			busy: true,
			busyElapsedMs: 500,
			themeName: "amethyst",
			modelName: "m",
			cwd: "/tmp",
			animationTimeMs: 45_000,
		};
		const lines = renderView(state, { width: 60, height: 40, theme: getTheme("amethyst")! });
		expect(lines.join("\n")).not.toContain("▟█████▙");
	});
	test("onLayout reports a positive maxScroll when content overflows a short viewport", () => {
		let reported: number | null = null;
		const rows = Array.from({ length: 60 }, (_, i) => ({
			kind: "assistant" as const,
			content: `line number ${i} of the transcript`,
			id: `a${i}`,
			revision: 0,
			status: "complete" as const,
		}));
		const state: import("./view.ts").ViewState = {
			rows,
			hiddenRows: 0,
			input: "> ",
			cursor: 2,
			busy: false,
			busyElapsedMs: 0,
			themeName: "graphite",
			modelName: "m",
			cwd: "/tmp",
		};
		renderView(state, {
			width: 60,
			height: 12,
			theme,
			onLayout: ({ maxScroll }) => {
				reported = maxScroll;
			},
		});
		expect(reported).not.toBeNull();
		expect(reported as unknown as number).toBeGreaterThan(0);
	});
	test("every theme renders a model picker with a selected band", () => {
		for (const name of themeNames()) {
			const t = getTheme(name);
			const lines = renderModelPicker(
				{ models: ["openai/gpt-4o", "deepseek/deepseek-chat"], current: "openai/gpt-4o", query: "", selected: 1 },
				60,
				t,
			);
			expect(lines.join("\n")).toContain("48;");
		}
	});
	test("welcome art isolation: pikachu chafa only in pikachu, pikachu art only in pikachu", () => {
		// Chafa pikachu yalnizca pikachu temasinda cikar; Nakata darbe isareti
		// pikachu temasinda hic cikmaz. Diger ozel sunumlarin (eva/sailor) kendi
		// sanati vardir, ikisini de tasimaz.
		for (const name of themeNames()) {
			const t = getTheme(name);
			const lines = renderView(
				{
					rows: [],
					hiddenRows: 0,
					input: "",
					cursor: 0,
					busy: false,
					animationTimeMs: 1000,
					themeName: name,
					modelName: "m",
					cwd: "/tmp",
					recentSessions: [],
					menu: null,
				},
				{ width: 80, height: 64, theme: t },
			);
			const plain = stripAnsi(lines.join("\n"));
			if (t.presentation === "pikachu") {
				expect(plain).toContain("PIKACHU VOLT");
			} else {
				expect(plain).not.toContain("PIKACHU VOLT");
			}
		}
	});
	test("pikachu command output (toolMeta) renders muted grey, not dim brown", () => {
		const t = getTheme("pikachu");
		expect(t.toolMeta).toBe("rgb(170,170,170)");
		// Fence body (command output) is painted with toolMeta.
		expect(colorToAnsi(t.toolMeta!)).toContain("38;2;170;170;170");
	});
	test("provider-only Working uses a moving shimmer", () => {
		const t = getTheme("graphite");
		const first = renderActivity(
			{
				busy: true,
				busyElapsedMs: 2500,
				animationTimeMs: 0,
			},
			60,
			t,
		);
		const next = renderActivity(
			{ busy: true, busyElapsedMs: 2500, animationTimeMs: 1000 },
			60,
			t,
		);
		const cycle = renderActivity(
			{ busy: true, busyElapsedMs: 2500, animationTimeMs: 2000 },
			60,
			t,
		);
		expect(stripAnsi(first[0]!)).toBe("● Working · 2.5s");
		expect(stripAnsi(next[0]!)).toBe("● Working · 2.5s");
		expect(first[0]).toBe(cycle[0]);
		const firstWorkingColor = first[0]!.match(/(\x1b\[38;2;[^m]+m)W/)?.[1];
		const nextWorkingColor = next[0]!.match(/(\x1b\[38;2;[^m]+m)W/)?.[1];
		expect(firstWorkingColor).toBeDefined();
		expect(nextWorkingColor).toBeDefined();
		expect(firstWorkingColor).not.toBe(nextWorkingColor);
	});
	test("busy activity escalates the stall message with stall length", () => {
		const t = getTheme("graphite");
		const render = (busyElapsedMs: number) =>
			stripAnsi(renderActivity({ busy: true, busyElapsedMs }, 80, t)[0]!);
		expect(render(30_000)).not.toContain("still at it");
		expect(render(61_000)).toContain("still at it");
		expect(render(81_000)).toContain("working through it");
		expect(render(101_000)).toContain("on it");
		expect(render(121_000)).toContain("taking a while");
		expect(render(181_000)).toContain("Esc to interrupt");
		// The live bar stays neutral white (no yellow/amber phase hue); the stall
		// is signalled by the suffix, not a colour shift.
		const stalled = renderActivity({ busy: true, busyElapsedMs: 61_000 }, 80, t);
		expect(stalled.join("\n")).not.toContain("[33m");
	});
	test("busy activity shows the concrete command target (historical Braille command UX)", () => {
		// HISTORICAL PARITY (837b857a, pre-Studio-refactor): the live Braille status
		// line shows `<spinner> <Verb> <concrete command> · elapsed`. The real shell
		// command (ls -la / git diff / rg "…") stays visible — a prior change that
		// dropped whitespace-containing targets silently stripped exactly these.
		const lines = renderActivity(
			{
				busy: true,
				busyElapsedMs: 6300,
				themeName: "graphite",
				rows: [
					row({
						kind: "tool",
						name: "Bash",
						preview: "ls -la /Users/macmini",
						status: "live",
					}),
				],
			},
			80,
			theme,
		);
		const line = stripAnsi(lines[0]!);
		// Braille spinner + phase verb + the FULL concrete command + elapsed.
		expect(line).toMatch(/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] /); // leading Braille spinner
		expect(line).toContain("ls -la /Users/macmini"); // concrete command, not stripped
		expect(line).toContain("· 6.3s");
	});
	test("a hidden overlay's live Bash entry still drives the default Braille command status", () => {
		const lines = renderActivity(
			{
				busy: true,
				busyElapsedMs: 2500,
				rows: [],
				toolOverlay: {
					visible: false,
					entries: [{ id: "bash", name: "Bash", preview: "cd src/runtime", output: "", status: "live" }],
				},
			} as never,
			80,
			theme,
		);
		const line = stripAnsi(lines[0]!);
		expect(line).toMatch(/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] /);
		expect(line).toContain("cd src/runtime");
		expect(line).not.toContain("Working");
	});
	test("a live Bash overlay keeps its command when generic thinking is also live", () => {
		// The provider's generic thinking event and the tool event commonly overlap.
		// The concrete shell operation must win: otherwise the bar degenerates to
		// `Working` exactly while the user needs to see the running command.
		const lines = renderActivity(
			{
				busy: true,
				busyElapsedMs: 2500,
				rows: [row({ kind: "thinking", status: "live" })],
				toolOverlay: {
					visible: false,
					entries: [{ id: "bash", name: "Bash", preview: "cd src/runtime", output: "", status: "live" }],
				},
			} as never,
			80,
			theme,
		);
		const line = stripAnsi(lines[0]!);
		expect(line).toMatch(/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] /);
		expect(line).toContain("cd src/runtime");
		expect(line).not.toContain("Working");
	});
	test("busy elapsed switches to mm:ss past one minute", () => {
		const t = getTheme("graphite");
		const under = renderActivity({ busy: true, busyElapsedMs: 59_500 }, 80, t);
		expect(stripAnsi(under[0]!)).toMatch(/· 59\.5s$/);
		const over = renderActivity({ busy: true, busyElapsedMs: 350_000 }, 80, t);
		expect(stripAnsi(over[0]!)).toMatch(/· 5:50$/);
		const exact = renderActivity({ busy: true, busyElapsedMs: 60_000 }, 80, t);
		expect(stripAnsi(exact[0]!)).toMatch(/· 1:00$/);
	});
});

describe("renderInput", () => {
	test("cursor marker sits at the cursor position", () => {
		const lines = renderInput("abc", 1, W, theme);
		expect(lines).toHaveLength(3);
		expect(stripAnsi(lines[1]!)).toContain("a█bc");
	});
	test("Shift+Tab modes recolor only the current composer band", () => {
		const modes = ["default", "acceptEdits", "plan", "bypassPermissions"];
		const bands = modes.map((mode) =>
			renderInput("keep current input", 18, W, theme, [], mode)[1],
		);
		expect(new Set(bands).size).toBe(modes.length);
		for (const band of bands) {
			expect(stripAnsi(band!)).toContain("keep current input█");
		}
	});
	test("cursor clamps to input bounds", () => {
		expect(stripAnsi(renderInput("ab", 99, W, theme)[1]!)).toContain("ab█");
		expect(stripAnsi(renderInput("ab", -1, W, theme)[1]!)).toContain("█ab");
	});
	test("empty input shows the Nakata placeholder without a prompt glyph", () => {
		const lines = renderInput("", 0, W, theme);
		expect(lines).toHaveLength(3);
		const text = stripAnsi(lines[1]!);
		expect(text).toContain("█Ask Nakata…");
		// The placeholder sits at the paragraph (left) edge of the middle row,
		// aligned with where typed input begins.
		expect(text.indexOf("█Ask Nakata…")).toBe(0);
		expect(stripAnsi(lines[2]!)).not.toContain("Ask Nakata…");
		expect(text).not.toContain("❯");
	});
	test("selection span renders inverted (SGR 7) without changing text", () => {
		const lines = renderInput("abcdef", 4, W, theme, [], "default", {
			start: 1,
			end: 4,
		});
		const raw = lines[1]!;
		expect(stripAnsi(raw)).toContain("abcd█ef");
		expect(raw).toContain("\x1b[7m");
		expect(raw).toContain("\x1b[0m");
	});
	test("null or empty selection renders plain", () => {
		const plain = renderInput("abcdef", 2, W, theme)[1]!;
		expect(plain).not.toContain("\x1b[7m");
		const empty = renderInput("abcdef", 2, W, theme, [], "default", {
			start: 3,
			end: 3,
		})[1]!;
		expect(empty).not.toContain("\x1b[7m");
	});
	test("wrapped input keeps its foreground colour on the second line", () => {
		// A long input wraps; the white composer text must not fall back to the
		// terminal's default grey on the wrapped line (SGR re-emit at the break).
		const lines = renderInput("x".repeat(80), 80, 40, theme);
		expect(lines.length).toBeGreaterThan(2);
		const second = lines[1]!;
		// White foreground re-emitted on the wrapped line (pure-white RGB now).
		expect(second).toContain("38;2;255;255;255");
		expect(stripAnsi(second)).toContain("x");
	});
});

describe("renderStatusBar", () => {
	test("shows model, effort and cwd footer", () => {
		const lines = renderStatusBar(
			{
				busy: false,
				modelName: "gpt-5",
				effort: "high",
				cwd: homedir(),
				contextTokens: 50,
				contextLimit: 100,
			},
			100,
			theme,
		);
		expect(stripAnsi(lines[0]!)).toContain("gpt-5");
		expect(stripAnsi(lines[0]!)).toContain("›high");
		expect(stripAnsi(lines[0]!)).toContain("· ~");
		expect(stripAnsi(lines[0]!)).toContain("shift+tab mode");
		expect(stripAnsi(lines[0]!)).toContain("50%");
		expect(stripAnsi(lines[0]!)).toContain("50 tok");
	});
	test("keeps the token counter visible before the first response", () => {
		const text = stripAnsi(
			renderStatusBar(
				{
					modelName: "gpt-5",
					contextTokens: 0,
					contextLimit: 110_000,
				},
				80,
				theme,
			)[0]!,
		);
		expect(text).toContain("0 tok");
		expect(text).toContain("0%");
	});
	test("surfaces wire reachability glyph: on, queued, off, and start-failure", () => {
		const bar = (wireStatus: { on: boolean; queued: number; error: boolean }) =>
			stripAnsi(renderStatusBar({ modelName: "m", cwd: "/x", wireStatus }, 118, theme)[0]!);
		expect(bar({ on: true, queued: 0, error: false })).toContain("wire ●");
		expect(bar({ on: true, queued: 3, error: false })).toContain("wire ● 3");
		expect(bar({ on: false, queued: 0, error: false })).toContain("wire ○");
		// A failed start must be visible even while "on" is false — this is the
		// silent-failure case that previously went unnoticed.
		expect(bar({ on: false, queued: 0, error: true })).toContain("wire ⚠");
	});
	test("keeps permission mode and context visible with a long model id", () => {
		const text = stripAnsi(renderStatusBar(
			{
				modelName: "nvidia/nemotron-3-ultra-550b-a55b:free",
				effort: "medium",
				cwd: "/Users/macmini/Projects/svelka-work",
				permissionMode: "acceptEdits",
				contextTokens: 32_768,
				contextLimit: 110_000,
			},
			118,
			theme,
		)[0]!);
		expect(text).toContain("accept edits");
		expect(text).toContain("30%");
		expect(text).toContain("32.8k");
		// The status line fills the full row width (right block pinned to the
		// corner, no mid-row hang); 118 = exactly one full row.
		expect(text.length).toBe(118);
	});
	test("status bar persistently surfaces pending control decisions", () => {
		const text = stripAnsi(
			renderStatusBar(
				{
					modelName: "m",
					permissionMode: "default",
					needsYou: 2,
				},
				80,
				theme,
			)[0]!,
		);
		expect(text).toContain("Needs You (2)");
	});

	test("session diff line returns the legacy +N -M tally", () => {
		const text = renderSessionDiff({ add: 12, del: 4 }, 80, theme)
			.map(stripAnsi)
			.join("\n");
		expect(text).toContain("+12 -4  lines this session");
		expect(renderSessionDiff({ add: 0, del: 0 }, 80, theme)).toEqual([]);
	});
	test("context bar paints a gradient and a visible empty tail", () => {
		const low = renderStatusBar(
			{ modelName: "m", contextTokens: 10, contextLimit: 100 },
			80,
			theme,
		)[0]!;
		// Low usage: green fill + grey ░ tail.
		expect(low).toContain("\x1b[38;2;90;200;120m");
		expect(stripAnsi(low)).toContain("░");
		const high = renderStatusBar(
			{ modelName: "m", contextTokens: 90, contextLimit: 100 },
			80,
			theme,
		)[0]!;
		// High usage: red fill, and the whole line shifts to the red accent.
		expect(high).toContain("\x1b[38;2;235;75;75m");
	});
	test("status bar never exceeds a narrow terminal width", () => {
		for (const width of [20, 24, 40, 80, 118]) {
			const line = renderStatusBar(
				{
					modelName: "provider/very-long-model-name",
					effort: "high",
					permissionMode: "acceptEdits",
					cwd: "/Users/macmini/Projects/svelka-work",
					contextTokens: 32_768,
					contextLimit: 110_000,
					customStatus: "a long status that is expendable",
					copyHint: "tests passed",
				},
				width,
				theme,
			)[0]!;
			expect(ansiVisibleWidth(line)).toBeLessThanOrEqual(width);
		}
	});
	test("active goal is visible below the composer", () => {
		const text = renderGoalStatus(
			{ condition: "all tests pass", elapsed: "2m 3s", paused: true },
			W,
			theme,
		)
			.map(stripAnsi)
			.join("\n");
		expect(text).toContain("goal all tests pass");
		expect(text).toContain("paused");
	});
	test("long goals occupy one task-focused footer row", () => {
		const lines = renderGoalStatus(
			{
				condition:
					"agent İnceleme Promptu (kopyala) GÖREV: WordPress Studio'nun mimarisini analiz et. ADIMLAR: depoyu klonla, paketleri incele ve akışı çıkar.",
				elapsed: "2s",
				paused: false,
			},
			44,
			theme,
		);
		const text = stripAnsi(lines.join("\n"));
		expect(lines).toHaveLength(1);
		expect(ansiVisibleWidth(lines[0]!)).toBeLessThanOrEqual(44);
		expect(text).toContain("WordPress Studio");
		expect(text).not.toContain("agent İnceleme Promptu");
		expect(text).not.toContain("ADIMLAR");
		expect(text).toContain("…");
	});
	test("busy activity sits above the input with a live elapsed time", () => {
		const lines = renderActivity(
			{
				busy: true,
				busyElapsedMs: 3000,
			},
			80,
			theme,
		);
		expect(stripAnsi(lines[0]!)).toMatch(/^● Working · 3\.0s$/);
	});
});

describe("renderRotatingTip", () => {
	test("renders the tip line with the Tip: prefix", () => {
		const lines = renderRotatingTip("Ctrl+P fold thinking · Ctrl+O expand tool output", W, theme);
		expect(lines.length).toBe(1);
		const text = stripAnsi(lines[0]!);
		expect(text).toContain("Tip: Ctrl+P fold thinking");
	});

	test("returns no line when there is no tip", () => {
		expect(renderRotatingTip(undefined, W, theme)).toEqual([]);
		expect(renderRotatingTip("", W, theme)).toEqual([]);
	});

	test("clips long tips to the terminal width", () => {
		const long = "x".repeat(200);
		for (const width of [20, 40, 80]) {
			const [line] = renderRotatingTip(long, width, theme);
			expect(ansiVisibleWidth(line!)).toBeLessThanOrEqual(width);
		}
	});
});

describe("renderQueued", () => {
	test("shows the queued message with a single left accent bar", () => {
		for (const busy of [true, false]) {
			const lines = renderQueued(["hello world"], W, theme, busy);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("hello world");
			expect(lines.join("\n")).toContain("\x1b[48;2;30;30;30m");
			expect(lines.join("\n")).toContain("\x1b[33m");
		}
	});
	test("keeps the bar to one row on narrow terminals", () => {
		for (const width of [20, 40, 80]) {
			const lines = renderQueued(["hello world"], width, theme, true).map(stripAnsi);
			expect(lines.every((l) => l.length <= width)).toBe(true);
		}
	});
	test("labels SYSTEM messages by their body", () => {
		const lines = renderQueued(["[SYSTEM: goal reached]"], W, theme, true);
		expect(lines.map(stripAnsi).join("\n")).toContain("goal reached");
	});
	test("multi-line queued message keeps continuation lines unlabelled", () => {
		const lines = renderQueued(["line one\nline two"], W, theme, true);
		expect(lines.map(stripAnsi).join("\n")).toContain("line two");
	});
});

describe("renderMenu", () => {
	const menu = {
		matches: ["model", "mode", "stats"],
		selected: 1,
		descriptions: new Map([
			["model", "switches provider/model"],
			["mode", "cycles permission"],
			["stats", "shows token usage"],
		]),
		kind: "slash" as const,
	};
	test("shows matches with descriptions and highlight", () => {
		const lines = renderMenu(menu, W, theme);
		const text = stripAnsi(lines.join("\n"));
		expect(text).toContain("/model");
		expect(text).toContain("/mode");
		expect(text).toContain("/stats");
		expect(text).toContain("switches provider/model");
		expect(text).toContain("❯ /mode");
	});
	test("caps the window at 10 rows and notes more", () => {
		const many = {
			matches: Array.from({ length: 15 }, (_, i) => `cmd${i}`),
			selected: 0,
			descriptions: new Map<string, string>(),
			kind: "slash" as const,
		};
		const lines = renderMenu(many, W, theme);
		expect(lines.length).toBeLessThanOrEqual(11);
		expect(stripAnsi(lines.join("\n"))).toContain("+5 more");
	});
});

describe("paste chips", () => {
	test("decidePasteChip collapses large pastes only", () => {
		expect(decidePasteChip("short", 0, 1)).toBeNull();
		expect(decidePasteChip("a".repeat(250), 0, 1)).toEqual({
			start: 0,
			end: 250,
			label: "[Pasted text #1 +250 chars]",
		});
		expect(decidePasteChip("a\nb\nc\nd", 0, 2)).toEqual({
			start: 0,
			end: 7,
			label: "[Pasted text #2 +3 lines]",
		});
	});
	test("shiftPasteChip shifts before, keeps after, drops overlap", () => {
		const chip = { start: 10, end: 20, label: "x" };
		expect(shiftPasteChip(chip, 0, 0, 3)).toEqual({ start: 13, end: 23, label: "x" });
		expect(shiftPasteChip(chip, 25, 25, 2)).toEqual(chip);
		expect(shiftPasteChip(chip, 15, 15, 2)).toBeNull();
	});
	test("shiftPasteChips re-anchors the whole list", () => {
		const chips = [
			{ start: 5, end: 10, label: "a" },
			{ start: 20, end: 30, label: "b" },
		];
		const out = shiftPasteChips(chips, 0, 0, 2);
		expect(out).toEqual([
			{ start: 7, end: 12, label: "a" },
			{ start: 22, end: 32, label: "b" },
		]);
	});
	test("renderInput collapses chips the cursor is outside of", () => {
		const lines = renderInput(
			"beforePASTEDafter",
			6,
			W,
			theme,
			[{ start: 6, end: 12, label: "[Pasted text #1 +6 chars]" }],
		);
		const text = stripAnsi(lines[1]!);
		expect(text).toContain("before");
		expect(text).toContain("[Pasted text #1 +6 chars]");
		expect(text).not.toContain("PASTED");
	});
	test("renderInput expands the chip the cursor sits inside", () => {
		const lines = renderInput(
			"beforePASTEDafter",
			9,
			W,
			theme,
			[{ start: 6, end: 12, label: "[Pasted text #1 +6 chars]" }],
		);
		const text = stripAnsi(lines[1]!);
		expect(text).toContain("PAS");
		expect(text).toContain("TED");
		expect(text).not.toContain("[Pasted text #1 +6 chars]");
	});
});

describe("renderView", () => {
	test("welcome titles strip terminal art pasted into the prompt", () => {
		const title = generateWelcomeTitle("re peers \u001b[2J\u001b[H █▀▀▀ █  █ ▂▄▅▅▅▄▃");
		expect(title).toBe("re peers");
	});
	test("composes transcript, input and footer within height", () => {
		const lines = renderView(
			{
				rows: [
					row({ kind: "assistant", content: "hi" }),
					row({ kind: "assistant", content: "hello" }),
				],
				hiddenRows: 0,
				input: "next",
				cursor: 4,
				busy: false,
				modelName: "m",
				cwd: "/tmp",
			},
			{ width: 40, height: 10, theme },
		);
		expect(lines.length).toBe(10);
		expect(lines.join("\n")).toContain("hello");
		expect(lines.join("\n")).toContain("next");
		expect(stripAnsi(lines.at(-1)!)).toContain("m");
	});
	test("narrow terminals keep the peer trigger and hide the dock", () => {
		const lines = renderView(
			{
				rows: [row({ kind: "assistant", content: "transcript stays usable" })],
				hiddenRows: 0,
				input: "",
				cursor: 0,
				busy: false,
				modelName: "model-x",
				cwd: "/tmp",
				wireDockOpen: true,
				wireAgents: [{ id: "peer1", hostname: "hermes", status: "online", live: "thinking" }],
			},
			{ width: 40, height: 20, theme },
		);
		const text = lines.map(stripAnsi).join("\n");
		expect(text).toContain("◈ peers · 1 online");
		expect(text).toContain("Alt+P widen");
		expect(text).not.toContain("PEER DOCK");
		expect(lines.every((line) => ansiVisibleWidth(line) <= 40)).toBe(true);
	});
	test("modal peer picker keeps the dock hidden", () => {
		const lines = renderView(
			{
				rows: [],
				hiddenRows: 0,
				input: "",
				cursor: 0,
				busy: false,
				modelName: "model-x",
				cwd: "/tmp",
				wireDockOpen: true,
				wireAgents: [{ id: "peer1", hostname: "hermes", status: "online", live: "idle" }],
				wirePicker: {
					peers: [{ id: "peer1", hostname: "hermes", live: "idle" }],
					selected: 0,
				},
			},
			{ width: 96, height: 20, theme },
		);
		const text = lines.map(stripAnsi).join("\n");
		expect(text).toContain("Wire · send message");
		expect(text).not.toContain("PEER DOCK");
	});
	test("short frames are top-padded so the composer stays at terminal bottom", () => {
		const lines = renderView(
			{
				rows: [],
				hiddenRows: 0,
				input: "",
				cursor: 0,
				busy: false,
				modelName: "model-x",
				cwd: "/tmp",
			},
			{ width: 40, height: 12, theme },
		);
		expect(lines).toHaveLength(12);
		expect(stripAnsi(lines[0]!)).toBe("");
		expect(stripAnsi(lines.at(-1)!)).toContain("model-x");
		// The blank row sits under the status bar, so the composer's middle
		// placeholder row moves one further from the bottom edge.
		expect(stripAnsi(lines.at(-4)!)).toContain("Ask Nakata…");
	});
	test("keeps one blank row between activity and the composer band", () => {
		const lines = renderView(
			{
				rows: [row({ kind: "tool", status: "live", name: "Bash", preview: "ls -la" })],
				hiddenRows: 0,
				input: "",
				cursor: 0,
				busy: true,
				busyElapsedMs: 1000,
				modelName: "model-x",
				cwd: "/tmp",
			},
			{ width: 60, height: 14, theme },
		);
		const plain = lines.map(stripAnsi);
		// `ls -la` is an inspection command → live phase verb "Checking".
		const activity = plain.findIndex((line) => line.includes("Checking ls -la"));
		const composer = plain.findIndex((line) => line.includes("Ask Nakata…"));

		expect(activity).toBeGreaterThanOrEqual(0);
		expect(composer).toBeGreaterThan(activity);
		// The composer's top band row is a full-width blank strip; the activity
		// row sits above it with one blank row of separation.
		expect(plain[composer - 1]!.trim()).toBe("");
	});
	test("reserves two blank rows above the reasoning shimmer", () => {
		const lines = renderView(
			{
				rows: [
					row({ kind: "user", content: "question" }),
					row({ kind: "thinking", content: "model thinking", status: "live" }),
					row({ kind: "assistant", content: "model answer" }),
				],
				hiddenRows: 0,
				input: "",
				cursor: 0,
				busy: true,
				busyElapsedMs: 1_000,
				modelName: "model-x",
				cwd: "/tmp",
			},
			{ width: 60, height: 24, theme },
		);
		const plain = lines.map(stripAnsi);
		// The live activity bar reads "⠹ Working · 1.0s"; the collapsed thinking
		// header reads "✻ Thinking…". Match the live bar specifically (spinner +
		// verb + timer) so the two strings never collide.
		const activity = plain.findIndex((line) => /Working · \d/.test(line));

		expect(activity).toBeGreaterThanOrEqual(2);
		expect(plain[activity - 1]!.trim()).toBe("");
		expect(plain[activity - 2]!.trim()).toBe("");
		expect(plain.findIndex((line) => line.includes("model answer"))).toBeLessThan(activity - 2);
	});

	test("logo scrolls away once the session has content (not pinned)", () => {
		const lines = renderView(
			{
				rows: [row({ kind: "assistant", content: "hello" })],
				hiddenRows: 0,
				input: "next",
				cursor: 4,
				busy: false,
				modelName: "m",
				cwd: "/tmp",
			},
			{ width: 40, height: 24, theme },
		);
		const text = stripAnsi(lines.join("\n"));
		// The welcome header is transient: once content exists the transcript
		// owns the viewport (TUI1 parity).
		expect(text).not.toContain("█▀▀▀ █  █ █▀▀▀");
		expect(text).toContain("hello");
		// The welcome-only tip line is gone once content exists.
		expect(text).not.toContain("Type a message to start");
	});
	test("welcome hides the seeded boot banner until the first user message", () => {
		const boot = row({
			id: "boot",
			kind: "system",
			content: `${LOGO_LINES.join("\n")}\nnakata model-x · /tmp\nboot tip\nType /help for commands.`,
		});
		const base = {
			rows: [boot],
			hiddenRows: 0,
			input: "",
			cursor: 0,
			busy: false,
			modelName: "model-x",
			cwd: "/tmp",
			recentSessions: [],
			menu: null,
		};
		const welcome = stripAnsi(renderView(base, { width: 80, height: 30, theme }).join("\n"));
		expect(welcome).toContain("Type a message to start");
		expect(welcome).toContain("nakata model-x · /tmp");
		// The welcome surface owns the wordmark.
		expect(welcome).toContain(LOGO_LINES[0]!);
		const _narrowWelcome = stripAnsi(renderView(base, { width: 40, height: 20, theme }).join("\n"));

		const afterFirstMessage = stripAnsi(
			renderView(
				{ ...base, rows: [boot, row({ kind: "user", content: "hello" })] },
				{ width: 80, height: 30, theme },
			).join("\n"),
		);
		expect(afterFirstMessage).not.toContain("Type a message to start");
		expect(afterFirstMessage).toContain("nakata model-x · /tmp");
	});
	test("welcome keeps the historical text header and omits broken art", () => {
		const mint = getTheme("mint");
		const lines = renderView(
			{
				rows: [],
				hiddenRows: 0,
				input: "",
				cursor: 0,
				busy: false,
				modelName: "model-x",
				cwd: "/tmp",
				recentSessions: [],
				menu: null,
			},
			{ width: 80, height: 30, theme: mint },
		);
		const text = stripAnsi(lines.join("\n"));
		const header = lines.find((line) => stripAnsi(line).includes("nakata model-x · /tmp"));
		expect(header).toBeDefined();
		expect(header).toContain(colorToAnsi(mint.system));
		// Welcome owns the wordmark.
		expect(text).toContain(LOGO_LINES[0]!);
	});
		test("welcome surface is vertically centered above the composer", () => {
			const lines = renderView(
				{
					rows: [],
					hiddenRows: 0,
					input: "",
					cursor: 0,
					busy: false,
					modelName: "model-x",
					cwd: "/tmp",
					recentSessions: [],
					menu: null,
				},
				{ width: 80, height: 36, theme },
			);
			const plain = lines.map(stripAnsi);
			const logoRow = plain.findIndex((line) => line.includes(LOGO_LINES[0]!));
			const composerRow = plain.findIndex((line) => line.includes("Ask Nakata…"));
			expect(logoRow).toBeGreaterThan(0);
			expect(composerRow).toBeGreaterThan(logoRow);
			expect(composerRow - logoRow).toBeGreaterThan(8);
		});
	test("welcome rows stay within narrow terminal widths", () => {
		const state = {
			rows: [],
			hiddenRows: 0,
			input: "",
			cursor: 0,
			busy: false,
			modelName: "provider/model-with-a-long-name",
			cwd: "/Users/macmini/Projects/svelka-work",
			recentSessions: [
				{ id: "1", seq: 1, title: "a session title that exceeds every narrow welcome width" },
			],
			menu: null,
		};
		for (const width of [20, 24, 40, 80]) {
			const lines = renderView(state, { width, height: 30, theme });
			expect(lines.every((line) => ansiVisibleWidth(line) <= width)).toBe(true);
		}
	});
	test("peer band and welcome logo keep one breathing row between them", () => {
		const lines = renderView(
			{
				rows: [],
				hiddenRows: 0,
				input: "",
				cursor: 0,
				busy: false,
				modelName: "model-x",
				cwd: "/tmp",
				recentSessions: [],
				menu: null,
				wireAgents: [
					{ id: "p1", hostname: "hermes", status: "online", live: "thinking" },
				],
			},
			{ width: 40, height: 24, theme },
		);
		const plain = lines.map(stripAnsi);
		const bandIdx = plain.findIndex((line) => line.includes("◈ peers · 1 online"));
		const logoIdx = plain.findIndex((line) => line.includes(LOGO_LINES[0]!));
		expect(bandIdx).toBeGreaterThanOrEqual(0);
		expect(logoIdx).toBeGreaterThan(bandIdx);
		expect(plain[bandIdx + 1]!.trim()).toBe("");
	});
	test("post-welcome boot banner keeps the historical moonless transcript", () => {
		const boot = row({
			kind: "system",
			content: `${LOGO_LINES.join("\n")}\nnakata model-x · /tmp`,
		});
		const lines = renderTranscriptRow(boot, 80, theme);
		expect(stripAnsi(lines[0]!)).toBe("nakata model-x · /tmp");
		expect(lines[0]).toContain(colorToAnsi(theme.system));
		expect(stripAnsi(lines.join("\n"))).not.toContain(LOGO_LINES[0]!);
	});
	test("welcome filters only the seeded boot banner, not other system rows", () => {
		const boot = row({
			id: "boot",
			kind: "system",
			content: `${LOGO_LINES.join("\n")}\nnakata model-x · /tmp`,
		});
		const lines = renderView(
			{
				rows: [row({ id: "notice", kind: "system", content: "status notice" }), boot],
				hiddenRows: 0,
				input: "",
				cursor: 0,
				busy: false,
				modelName: "model-x",
				cwd: "/tmp",
				recentSessions: [],
				menu: null,
			},
			{ width: 80, height: 30, theme },
		);
		const text = stripAnsi(lines.join("\n"));
		expect(text.match(/nakata model-x · \/tmp/g)?.length).toBe(1);
		expect(text).toContain("status notice");
	});
	test("older transcript history does not show the welcome surface", () => {
		const boot = row({
			id: "boot",
			kind: "system",
			content: `${LOGO_LINES.join("\n")}\nnakata model-x · /tmp\nboot tip\nType /help for commands.`,
		});
		const lines = renderView(
			{
				rows: [boot],
				hiddenRows: 0,
				input: "",
				cursor: 0,
				busy: false,
				modelName: "model-x",
				cwd: "/tmp",
				recentSessions: [],
				menu: null,
				transcriptScroll: 1,
			},
			{ width: 80, height: 30, theme },
		);
		const text = stripAnsi(lines.join("\n"));
		expect(text).toContain("▼ you're viewing older history");
		expect(text).not.toContain("Type a message to start");
		expect(text).not.toContain("Recent sessions");
	});

	test("scrolled-up banner counts messages that arrived meanwhile", () => {
		const rows = Array.from({ length: 40 }, (_, i) =>
			row({ id: `a${i}`, kind: "assistant", content: `reply number ${i}` }));
		const render = (unseenMessages?: number) => stripAnsi(renderView(
			{
				rows,
				hiddenRows: 0,
				input: "",
				cursor: 0,
				busy: false,
				modelName: "model-x",
				cwd: "/tmp",
				recentSessions: [],
				menu: null,
				transcriptScroll: 5,
				unseenMessages,
			},
			{ width: 80, height: 20, theme },
		).join("\n"));
		expect(render(1)).toContain("1 new message (click) ↓");
		expect(render(3)).toContain("3 new messages (click) ↓");
		expect(render(0)).toContain("▼ you're viewing older history");
		expect(render(undefined)).toContain("▼ you're viewing older history");
	});

	test("scrolled-up banner gets a blank line of separation under the wire peer band", () => {
		const rows = Array.from({ length: 40 }, (_, i) =>
			row({ id: `a${i}`, kind: "assistant", content: `reply number ${i}` }));
		const lines = stripAnsi(renderView(
			{
				rows,
				hiddenRows: 0,
				input: "",
				cursor: 0,
				busy: false,
				modelName: "model-x",
				cwd: "/tmp",
				transcriptScroll: 5,
				unseenMessages: 52,
				wireAgents: [{ id: "peer1", hostname: "hermes", status: "online", live: "idle" }],
			},
			{ width: 80, height: 20, theme },
		).join("\n"));
		expect(lines).toContain("peers · 1 online");
		expect(lines).toContain("52 new messages (click) ↓");
		// The band and the banner must not sit on consecutive lines.
		const peerIdx = lines.split("\n").findIndex((l) => l.includes("peers · 1 online"));
		const bannerIdx = lines.split("\n").findIndex((l) => l.includes("52 new messages"));
		expect(bannerIdx).toBeGreaterThan(peerIdx + 1);
	});

	test("exitHint shows the Ctrl+C exit guard line above the composer", () => {
		const lines = renderView(
			{
				rows: [],
				hiddenRows: 0,
				input: "",
				cursor: 0,
				busy: false,
				exitHint: true,
				modelName: "m",
				cwd: "/tmp",
			},
			{ width: 40, height: 12, theme },
		);
		const plain = stripAnsi(lines.join("\n"));
		expect(plain).toContain("Press Ctrl+C again to exit");
	});

	catTest("welcome shows the rotating tip on the start line", () => {
		const lines = renderView(
			{
				rows: [],
				hiddenRows: 0,
				input: "",
				cursor: 0,
				busy: false,
				modelName: "m",
				cwd: "/tmp",
				recentSessions: [],
				menu: null,
				welcomeTip: "Ctrl+P fold thinking · Ctrl+O expand tool output",
			},
			{ width: 79, height: 30, theme },
		);
		const plain = stripAnsi(lines.join("\n"));
		expect(plain).toContain("Type a message to start");
		expect(plain).toContain("Ctrl+P fold thinking · Ctrl+O expand tool output");
	});

	test("pttActive shows the recording indicator above the composer", () => {
		const lines = renderView(
			{
				rows: [],
				hiddenRows: 0,
				input: "draft",
				cursor: 5,
				busy: false,
				pttActive: true,
				modelName: "m",
				cwd: "/tmp",
			},
			{ width: 40, height: 12, theme },
		);
		const plain = stripAnsi(lines.join("\n"));
		expect(plain).toContain("● recording…");
		expect(plain).toContain("Space: stop");
		expect(plain).toContain("draft");
	});

	test("transcription and enabled mode have distinct composer hints", () => {
		const state = { rows: [], hiddenRows: 0, input: "", cursor: 0, busy: false, modelName: "m", cwd: "/tmp" };
		const transcribing = stripAnsi(renderView({ ...state, pttTranscribing: true }, { width: 80, height: 20, theme }).join("\n"));
		expect(transcribing).toContain("Transcribing audio");
		expect(transcribing).not.toContain("recording");
		const enabled = stripAnsi(renderView({ ...state, voiceInputEnabled: true }, { width: 80, height: 20, theme }).join("\n"));
		expect(enabled).toContain("Space: start/stop");
		expect(enabled).not.toContain("recording");
	});

	test("pttActive false renders no recording indicator", () => {
		const lines = renderView(
			{
				rows: [],
				hiddenRows: 0,
				input: "draft",
				cursor: 5,
				busy: false,
				modelName: "m",
				cwd: "/tmp",
			},
			{ width: 40, height: 12, theme },
		);
		expect(stripAnsi(lines.join("\n"))).not.toContain("● recording…");
	});
	test("transcript is trimmed when height is small", () => {
		const lines = renderView(
			{
				rows: [
					row({ kind: "assistant", content: "one" }),
					row({ kind: "assistant", content: "two" }),
					row({ kind: "assistant", content: "three" }),
				],
				hiddenRows: 0,
				input: "",
				cursor: 0,
				busy: false,
				modelName: "m",
				cwd: "/tmp",
			},
			{ width: 40, height: 4, theme },
		);
		expect(lines.length).toBeLessThanOrEqual(4);
		expect(stripAnsi(lines.join("\n"))).toContain("three");
		expect(stripAnsi(lines.join("\n"))).not.toContain("one");
	});
	test("animation frames do not render transcript rows already outside the viewport", () => {
		const poison = row({ kind: "assistant", content: "old" });
		Object.defineProperty(poison, "content", {
			get: () => {
				throw new Error("offscreen row rendered");
			},
		});
		const rows = [
			poison,
			...Array.from({ length: 30 }, (_, index) =>
				row({ id: `recent-${index}`, kind: "assistant", content: `recent ${index}` }),
			),
		];
		expect(() =>
			renderView(
				{
					rows,
					hiddenRows: 0,
					input: "",
					cursor: 0,
					busy: true,
					modelName: "mock",
					cwd: "/tmp",
				},
				{ width: 80, height: 12, theme },
			),
		).not.toThrow();
	});
	test("transcriptScroll shifts the window up through older rows", () => {
		const rows = Array.from({ length: 20 }, (_, index) =>
			row({ id: `m-${index}`, kind: "assistant", content: `message ${index}` }),
		);
		const base = () =>
			renderView(
				{
					rows,
					hiddenRows: 0,
					input: "",
					cursor: 0,
					busy: false,
					modelName: "m",
					cwd: "/tmp",
				},
				{ width: 40, height: 10, theme },
			);
		const atBottom = stripAnsi(base().join("\n"));
		expect(atBottom).toContain("message 19");
		expect(atBottom).not.toContain("message 0");
		const scrolled = stripAnsi(
			renderView(
				{
					rows,
					hiddenRows: 0,
					input: "",
					cursor: 0,
					busy: false,
					modelName: "m",
					cwd: "/tmp",
					transcriptScroll: 30,
				},
				{ width: 40, height: 10, theme },
			).join("\n"),
		);
		expect(scrolled).toContain("message 0");
		expect(scrolled).not.toContain("message 19");
	});
	test("manual scroll walks the MIDDLE of a long transcript, not just the oldest rows", () => {
		const rows = Array.from({ length: 60 }, (_, index) =>
			row({ id: `m-${index}`, kind: "assistant", content: `message ${index}` }),
		);
		const scrolled = stripAnsi(
			renderView(
				{
					rows,
					hiddenRows: 0,
					input: "",
					cursor: 0,
					busy: false,
					modelName: "m",
					cwd: "/tmp",
					transcriptScroll: 30,
				},
				{ width: 40, height: 10, theme },
			).join("\n"),
		);
		// The banner row is visible and the window is exactly the rows that fit.
		expect(scrolled).toContain("▼ you're viewing older history");
		expect(scrolled).toContain("message 27");
		expect(scrolled).not.toContain("message 30");
		expect(scrolled).not.toContain("message 0");
		expect(scrolled).not.toContain("message 59");
	});
	test("conversational turn renders no divider", () => {
		const lines = renderView(
			{
				rows: [
					row({ kind: "user", content: "question" }),
					row({ kind: "assistant", content: "answer" }),
				],
				hiddenRows: 0,
				input: "",
				cursor: 0,
				busy: false,
				modelName: "m",
				cwd: "/tmp",
			},
			{ width: 40, height: 10, theme },
		);
		expect(lines.filter((line) => stripAnsi(line) === "─".repeat(40))).toHaveLength(0);
	});
	test("short tool-backed turn (1-2 tools) renders no divider", () => {
		const lines = renderView(
			{
				rows: [
					row({ kind: "user", content: "question" }),
					row({ kind: "tool", name: "Grep", content: "foo", status: "complete" }),
					row({ kind: "assistant", content: "working", status: "live" }),
				],
				hiddenRows: 0,
				input: "next",
				cursor: 4,
				busy: true,
				modelName: "m",
				cwd: "/tmp",
			},
			{ width: 40, height: 10, theme },
		);
		expect(lines.filter((line) => stripAnsi(line) === "─".repeat(40))).toHaveLength(0);
	});
	test("long tool-backed turn (3+ tools) gets a blank-row boundary, NOT a rule", () => {
		const lines = renderView(
			{
				rows: [
					row({ kind: "user", content: "question" }),
					row({ kind: "tool", name: "Grep", content: "foo", status: "complete" }),
					row({ kind: "tool", name: "Read", content: "bar", status: "complete" }),
					row({ kind: "tool", name: "Bash", content: "baz", status: "complete" }),
					row({ kind: "assistant", content: "working", status: "live" }),
				],
				hiddenRows: 0,
				input: "next",
				cursor: 4,
				busy: true,
				modelName: "m",
				cwd: "/tmp",
			},
			{ width: 40, height: 14, theme },
		);
		// Separator noise removed: NO horizontal rule between activity and reply.
		expect(lines.filter((line) => stripAnsi(line) === "─".repeat(40))).toHaveLength(0);
		// The reply is preceded by one blank breathing row (whitespace boundary).
		const replyIdx = lines.findIndex((line) => stripAnsi(line).includes("working"));
		expect(replyIdx).toBeGreaterThan(0);
		expect(stripAnsi(lines[replyIdx - 1]!).trim()).toBe("");
	});
	test("selection uses final screen coordinates in padded and clipped transcripts", () => {
		for (const count of [1, 80]) {
			const state = {
				rows: Array.from({ length: count }, (_, i) => row({ kind: "assistant", content: `message${i} alpha beta gamma` })),
				hiddenRows: 0, input: "", cursor: 0, busy: false, modelName: "m", cwd: "/tmp",
			};
			const options = { width: 40, height: 14, theme };
			const plain = renderView(state, options).map(stripAnsi);
			const index = plain.findIndex((line) => line.includes("beta"));
			expect(index).toBeGreaterThanOrEqual(0);
			const col = plain[index]!.indexOf("beta") + 1;
			const selected = renderView({ ...state, selectionSpan: { from: index + 1, to: index + 1, fromCol: col, toCol: col + 3 } }, options);
			expect(selected.map(stripAnsi)).toEqual(plain);
			expect(selected.flatMap((line, i) => line.includes("\x1b[7m") ? [i] : [])).toEqual([index]);
			expect(selected[index]).toContain("\x1b[7mbeta\x1b[27m");
		}
	});
	test("drag selection band covers the WHOLE row, not just the first colour segment", () => {
		// Regression: the band was `\x1b[7m<line>\x1b[0m`, but the line already
		// contains coloured spans each ending in RESET; the first inner RESET killed
		// reverse-video, so the highlight only covered the first segment while a
		// drag-copy still grabbed the full row ("selection shows up half-highlighted").
		const lines = renderView(
			{
				rows: [
					row({ kind: "assistant", content: "alpha beta gamma delta epsilon" }),
				],
				hiddenRows: 0,
				input: "",
				cursor: 0,
				busy: false,
				modelName: "m",
				cwd: "/tmp",
				// Select every transcript row so at least one content row is banded.
				selectionSpan: { from: 1, to: 14 },
			},
			{ width: 40, height: 14, theme },
		);
		const REVERSE = "\x1b[7m";
		// Find a banded row that carries the selected content.
		const banded = lines.find(
			(l) => l.includes(REVERSE) && stripAnsi(l).includes("alpha"),
		);
		expect(banded).toBeDefined();
		// After EVERY RESET in the banded row, reverse-video must be re-opened, so
		// the band never dies mid-row. Equivalently: no RESET is left without a
		// following \x1b[7m before the row ends (the final trailing RESET aside).
		const segments = banded!.split("\x1b[0m");
		// Every non-final segment must re-open reverse-video for the next chunk.
		for (let i = 0; i < segments.length - 1; i++) {
			const next = segments[i + 1] ?? "";
			if (next.length === 0) continue; // trailing RESET, nothing after it
			expect(next.startsWith(REVERSE)).toBe(true);
		}
	});
	test("reasoning inside a work phase is absorbed into the activity, never a raw Thinking row", () => {
		const lines = renderView(
			{
				rows: [
					row({ kind: "user", content: "question" }),
					row({ kind: "tool", name: "Grep", content: "foo", status: "complete" }),
					row({ kind: "tool", name: "Read", content: "bar", status: "complete" }),
					row({ kind: "tool", name: "Bash", preview: "ls", content: "baz", status: "complete" }),
					// Provider reasoning after concrete work: ACTIVITY PRESENTATION
					// INVARIANT says this is absorbed into the activity group, not a
					// standalone grey reasoning paragraph.
					row({ kind: "thinking", content: "Let me now write the answer", status: "complete" }),
					row({ kind: "assistant", content: "answer" }),
				],
				hiddenRows: 0,
				input: "",
				cursor: 0,
				busy: false,
				modelName: "m",
				cwd: "/tmp",
			},
			{ width: 40, height: 14, theme },
		);
		const plain = lines.map((l) => stripAnsi(l));
		// The raw reasoning text NEVER appears as prose.
		expect(plain.some((line) => line.includes("Let me now write"))).toBe(false);
		expect(plain.some((line) => line.includes("Thinking"))).toBe(false);
		// One settled activity row summarises the phase; the reply follows it.
		const activityIdx = plain.findIndex((line) => /● (Inspected|Read|Checked|Ran|Explored|Searched|Researched)/.test(line));
		const answerIdx = plain.findIndex((line) => line.includes("answer"));
		expect(activityIdx).toBeGreaterThanOrEqual(0);
		expect(answerIdx).toBeGreaterThan(activityIdx);
	});
	test("reply-leading reasoning does not enter the transcript", () => {
		const lines = renderView(
			{
				rows: [
					row({ kind: "user", content: "question" }),
					row({ kind: "thinking", content: "reasoning\nsecond line", status: "complete" }),
					row({ kind: "assistant", content: "answer" }),
				],
				hiddenRows: 0,
				input: "",
				cursor: 0,
				busy: false,
				modelName: "m",
				cwd: "/tmp",
			},
			{ width: 40, height: 14, theme },
		);
		const plain = lines.map((l) => stripAnsi(l));
		const answerIdx = plain.findIndex((line) => line.includes("answer"));
		expect(answerIdx).toBeGreaterThanOrEqual(0);
		expect(plain.some((line) => line.includes("Thinking"))).toBe(false);
		expect(plain.some((line) => line.includes("reasoning"))).toBe(false);
	});
	test("consecutive assistant rows share one whitespace boundary, no rule", () => {
		const lines = renderView(
			{
				rows: [
					row({ kind: "user", content: "question" }),
					row({ kind: "tool", name: "Grep", content: "foo", status: "complete" }),
					row({ kind: "tool", name: "Read", content: "bar", status: "complete" }),
					row({ kind: "tool", name: "Bash", content: "baz", status: "complete" }),
					row({ kind: "assistant", content: "first" }),
					row({ kind: "assistant", content: "second" }),
				],
				hiddenRows: 0,
				input: "",
				cursor: 0,
				busy: false,
				modelName: "m",
				cwd: "/tmp",
			},
			{ width: 40, height: 14, theme },
		);
		// Consecutive assistant rows share ONE whitespace boundary and never a rule.
		expect(lines.filter((line) => stripAnsi(line) === "─".repeat(40))).toHaveLength(0);
	});
	test("tool rows do not each stack a divider before the reply", () => {
		const lines = renderView(
			{
				rows: [
					row({ kind: "user", content: "question" }),
					row({ kind: "assistant", content: "a", status: "live" }),
					row({ kind: "user", content: "again" }),
					row({ kind: "tool", name: "Grep", content: "foo", status: "complete" }),
					row({ kind: "tool", name: "Read", content: "bar", status: "complete" }),
					row({ kind: "tool", name: "Bash", content: "baz", status: "complete" }),
					row({ kind: "assistant", content: "reply", status: "live" }),
				],
				hiddenRows: 0,
				input: "",
				cursor: 0,
				busy: true,
				modelName: "m",
				cwd: "/tmp",
			},
			{ width: 40, height: 20, theme },
		);
		// Only the visible user row ("again") gets a turn-boundary rule; the
		// activity stream between user rows stays whitespace-separated.
		const dividers = lines.filter((line) => stripAnsi(line) === "─".repeat(40));
		expect(dividers).toHaveLength(1);
	});
	test("INVARIANT: a dense mixed activity stream emits zero horizontal rules", () => {
		// Guard against separator-spam regression: whatever tool/event kinds are
		// interleaved inside a single agent turn, the transcript stays a continuous
		// whitespace-separated feed — never a stack of rule-delimited panels.
		const W2 = 50;
		const lines = renderView(
			{
				rows: [
					row({ kind: "user", content: "do a big task" }),
					row({ kind: "thinking", content: "plan", status: "complete" }),
					row({ kind: "tool", name: "Read", preview: "a.ts", status: "complete" }),
					row({ kind: "tool", name: "Grep", preview: "x", status: "complete" }),
					row({ kind: "tool", name: "Bash", preview: "git status", status: "complete" }),
					row({ kind: "assistant", content: "progress: now editing" }),
					row({ kind: "thinking", content: "more", status: "complete" }),
					row({ kind: "tool", name: "Edit", preview: "a.ts", diff: "-x\n+y", status: "complete" }),
					row({ kind: "tool", name: "Test", preview: "a.test.ts", content: "3 passed", status: "complete" }),
					row({ kind: "assistant", content: "final answer" }),
				],
				hiddenRows: 0,
				input: "",
				cursor: 0,
				busy: false,
				modelName: "m",
				cwd: "/tmp",
			},
			{ width: W2, height: 40, theme },
		);
		// Only the single user row gets a turn-boundary rule; the dense activity
		// stream inside the agent turn stays whitespace-separated.
		expect(lines.filter((line) => stripAnsi(line) === "─".repeat(W2))).toHaveLength(1);
	});
	test("legacy picker chrome is boxed inside the Nakata shell", () => {
		const lines = renderView(
			{
				rows: [],
				hiddenRows: 0,
				input: "",
				cursor: 0,
				busy: false,
				modelName: "openai/gpt-5.5",
				cwd: "/tmp",
				modelPicker: {
					models: ["openai/gpt-5.5"],
					current: "openai/gpt-5.5",
					query: "",
					selected: 0,
				},
			},
			{ width: 80, height: 24, theme },
		);
		const plain = lines.map(stripAnsi);
		expect(plain.some((line) => line.startsWith(" ╭"))).toBe(true);
		expect(plain.some((line) => line.includes("│ Select model"))).toBe(true);
		expect(plain.some((line) => line.startsWith(" ╰"))).toBe(true);
		expect(plain.join("\n")).not.toContain("Ask Nakata…");
		expect(plain.every((line) => line.length <= 80)).toBe(true);
	});
	test("AskUserQuestion owns the composer and hides the busy activity row", () => {
		const lines = renderView(
			{
				rows: [],
				hiddenRows: 0,
				input: "",
				cursor: 0,
				busy: true,
				busyElapsedMs: 4_000,
				modelName: "mock-model",
				cwd: "/tmp",
				question: createQuestionState({
					question: "Hangi yön?",
					options: [{ label: "Birebir" }],
					multiSelect: false,
					resolve: () => {},
				}),
			},
			{ width: 80, height: 24, theme },
		).map(stripAnsi).join("\n");
		expect(lines).toContain("Hangi yön?");
		expect(lines).not.toContain("Ask Nakata…");
		expect(lines).not.toContain("Working");
	});
	test("dense turn chrome keeps the newest transcript row visible", () => {
		const lines = renderView(
			{
				rows: [row({ kind: "assistant", content: "newest transcript message" })],
				hiddenRows: 0,
				input: "",
				cursor: 0,
				busy: true,
				busyElapsedMs: 2_000,
				modelName: "provider/model",
				cwd: "/tmp",
				queued: ["interrupt now"],
				sessionDiff: { add: 4, del: 1 },
				goal: { condition: "all tests pass", elapsed: "2s", paused: false },
			},
			{ width: 40, height: 14, theme },
		);
		expect(lines).toHaveLength(14);
		expect(stripAnsi(lines.join("\n"))).toContain("newest transcript message");
		expect(lines.every((line) => ansiVisibleWidth(line) <= 40)).toBe(true);
	});
});

describe("picker overlays", () => {
	test("model picker marks a vision-capable model with a distinct badge, not the key dot", () => {
		// openai/gpt-4o is vision-capable (modelSupportsVision); deepseek/deepseek-chat
		// is not. The row for each must differ ONLY by the eye badge (👁), never by
		// reusing the key-availability dot (●/○) as a stand-in vision signal.
		const lines = renderModelPicker(
			{
				models: ["deepseek/deepseek-chat", "openai/gpt-4o"],
				current: "deepseek/deepseek-chat",
				query: "",
				selected: 0,
			},
			W,
			theme,
		);
		const plain = lines.map(stripAnsi);
		const visionRow = plain.find((l) => l.includes("gpt-4o"));
		const textOnlyRow = plain.find((l) => l.includes("deepseek-chat") && !l.includes("Select model"));
		expect(visionRow).toContain("👁");
		expect(textOnlyRow).not.toContain("👁");
	});
	test("model picker detail panel names vision capability for the selected model", () => {
		const visionLines = renderModelPicker(
			{
				models: ["deepseek/deepseek-chat", "openai/gpt-4o"],
				current: "deepseek/deepseek-chat",
				query: "",
				selected: 1,
			},
			W,
			theme,
		);
		expect(stripAnsi(visionLines.join("\n"))).toContain("vision-capable");
		const textOnlyLines = renderModelPicker(
			{
				models: ["deepseek/deepseek-chat", "openai/gpt-4o"],
				current: "deepseek/deepseek-chat",
				query: "",
				selected: 0,
			},
			W,
			theme,
		);
		expect(stripAnsi(textOnlyLines.join("\n"))).toContain("text-only");
	});
	test("model picker shows title, search box and current marker", () => {
		const lines = renderModelPicker(
			{
				models: ["deepseek/deepseek-chat", "openai/gpt-4o"],
				current: "deepseek/deepseek-chat",
				query: "",
				selected: 0,
			},
			W,
			theme,
		);
		const text = lines.map(stripAnsi).join("\n");
		expect(text).toContain("Select model");
		expect(text).toContain("Type to search models");
		expect(text).toContain("✓ current");
	});
	test("model picker paints search frame with blue-gray and key dot green when configured", () => {
		const lines = renderModelPicker(
			{
				models: ["deepseek/deepseek-chat", "openai/gpt-4o"],
				current: "deepseek/deepseek-chat",
				query: "",
				selected: 0,
			},
			W,
			theme,
		);
		const joined = lines.join("\n");
		// Search frame border uses the fixed blue-gray picker accent (38;2;112;142;170).
		// Key availability dot is now ansi:green (32m) when key exists, theme-independent.
		expect(joined).toContain("\x1b[38;2;112;142;170m");
		// Verify green dot when a key is configured (hasKey -> ansi:green = 32m)
		const saved = process.env.DEEPSEEK_API_KEY;
		process.env.DEEPSEEK_API_KEY = "test-key-green-dot";
		try {
			const withKey = renderModelPicker(
				{
					models: ["deepseek-v4-pro", "glm-5.3-flash"],
					current: "deepseek-v4-pro",
					query: "",
					selected: 0,
				},
				W,
				theme,
			).join("\n");
			expect(withKey).toContain("\x1b[32m●");
		} finally {
			if (saved === undefined) delete process.env.DEEPSEEK_API_KEY;
			else process.env.DEEPSEEK_API_KEY = saved;
		}
	});
	test("model picker filters by query", () => {
		const lines = renderModelPicker(
			{
				models: ["deepseek/deepseek-chat", "openai/gpt-4o"],
				current: "deepseek/deepseek-chat",
				query: "gpt",
				selected: 0,
			},
			W,
			theme,
		);
		const text = lines.map(stripAnsi).join("\n");
		expect(text).toContain("gpt-4o");
		expect(text).not.toContain("deepseek-chat");
		expect(text).toContain("1/2");
		expect(text).toContain("Esc clear search");
	});
	test("model picker keeps the selected row foreground after colored segments", () => {
		const lines = renderModelPicker(
			{
				models: ["deepseek/deepseek-chat", "openai/gpt-4o"],
				current: "deepseek/deepseek-chat",
				query: "",
				selected: 0,
			},
			W,
			theme,
		);
		const selectedLine = lines.find((line) => stripAnsi(line).includes("deepseek-chat"));
		expect(selectedLine).toBeDefined();
		const resets = selectedLine!.split("\x1b[0m");
		expect(resets.length).toBeGreaterThan(2);
		for (const segment of resets.slice(0, -1).slice(1)) {
			expect(segment).toContain("48;2;112;142;170");
			expect(segment).toContain("38;2;18;24;30");
		}
	});
	test("model picker paints the selected row with a background band", () => {
		const lines = renderModelPicker(
			{
				models: ["deepseek/deepseek-chat", "openai/gpt-4o"],
				current: "deepseek/deepseek-chat",
				query: "",
				selected: 1,
			},
			W,
			theme,
		);
		// The selected row (index 1) carries a blue-gray bg band
		// (48;2;112;142;170) + bold dark fg.
		const selectedLine = lines.find((l) => stripAnsi(l).includes("gpt-4o"));
		expect(selectedLine).toBeDefined();
		expect(selectedLine!).toContain("48;2;112;142;170");
		expect(selectedLine!).toContain("\x1b[1m");
		// The non-selected row has no bg band.
		const unselectedLine = lines.find((l) => stripAnsi(l).includes("deepseek-chat"));
		expect(unselectedLine).toBeDefined();
		expect(unselectedLine!).not.toContain("48;");
	});
	test("model picker marks key availability with dot + no-key note", () => {
		// The render reads API keys from env; clear them so the "(no key)"
		// branch is exercised regardless of the host machine's secrets. Also clear
		// SVELKA_PROVIDER: resolveProviderConfig falls back to the global provider
		// override when the model id isn't self-identifying (the test fixtures
		// "deepseek/deepseek-chat" / "openai/gpt-4o" detect as "custom"), so a host
		// SVELKA_PROVIDER=ollama would mark every row with OLLAMA_API_KEY instead.
		const saved = {
			DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
			OPENAI_API_KEY: process.env.OPENAI_API_KEY,
			ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
			GEMINI_API_KEY: process.env.GEMINI_API_KEY,
			SVELKA_PROVIDER: process.env.SVELKA_PROVIDER,
			SVELKA_PROVIDER_KEY: process.env.SVELKA_PROVIDER_KEY,
			SVELKA_PROVIDER_KEYS: process.env.SVELKA_PROVIDER_KEYS,
		};
		delete process.env.DEEPSEEK_API_KEY;
		delete process.env.OPENAI_API_KEY;
		delete process.env.ANTHROPIC_API_KEY;
		delete process.env.GEMINI_API_KEY;
		delete process.env.SVELKA_PROVIDER;
		delete process.env.SVELKA_PROVIDER_KEY;
		delete process.env.SVELKA_PROVIDER_KEYS;
		try {
			const lines = renderModelPicker(
				{
					models: ["deepseek/deepseek-chat", "openai/gpt-4o"],
					current: "deepseek/deepseek-chat",
					query: "",
					selected: 0,
				},
				W,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			// Every model row carries a key dot (● or ○) and a "(no key)" note when
			// the provider has no API key configured.
			expect(text).toMatch(/[●○]/);
			expect(text).toContain("(no key)");
		} finally {
			for (const [k, v] of Object.entries(saved)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
	});
	test("effort picker draws the axis and labels", () => {
		const lines = renderEffortPicker(
			{ levels: ["low", "medium", "high", "max", "ultracode"], current: "medium", selected: 1 },
			W,
			theme,
		);
		const text = lines.map(stripAnsi).join("\n");
		expect(text).toContain("Faster");
		expect(text).toContain("Smarter");
		expect(text).toContain("ultracode");
		expect(text).toContain("xhigh +");
		expect(text).toContain("workflows");
		const plain = lines.map(stripAnsi);
		const axis = plain.find((line) => line.includes("▲"))!;
		const labels = plain.find((line) => line.includes("medium"))!;
		expect(Math.abs(axis.indexOf("▲") - (labels.indexOf("medium") + 3))).toBeLessThanOrEqual(1);
	});
	test("effort picker paints the ultracode tier with the orange turbo accent", () => {
		const lines = renderEffortPicker(
			{ levels: ["low", "medium", "high", "max", "ultracode"], current: "ultracode", selected: 4 },
			W,
			theme,
		);
		const text = lines.join("\n");
		// The turbo tier is highlighted with the fixed orange accent on the axis,
		// active label and the "ultracode" label itself, distinct from the rest.
		// colorToAnsi emits the truecolor SGR `38;2;255;140;0m` for the orange.
		expect(text).toContain("\x1b[38;2;255;140;0m");
		expect(stripAnsi(text).indexOf("ultracode")).toBeGreaterThan(-1);
	});
	test("ultracode picker reproduces the legacy animated wave and pulse", () => {
		const picker = {
			levels: ["low", "medium", "high", "xhigh", "max", "ultracode"],
			current: "medium",
			selected: 5,
		};
		const first = renderEffortPicker(picker, 100, theme, 0);
		const next = renderEffortPicker(picker, 100, theme, 300);
		const firstText = first.join("\n");
		const firstPlain = first.map(stripAnsi);
		expect(firstPlain.some((line) => line.includes("Faster") && line.includes("Smarter"))).toBe(true);
		expect(firstPlain.join("\n")).toMatch(/[▁▃▅▇]/);
		expect(firstText).toContain("\x1b[48;2;");
		expect(next.join("\n")).not.toBe(firstText);
		expect(shouldAnimateEffortPicker(picker)).toBe(true);
		expect(shouldAnimateEffortPicker({ ...picker, selected: 4 })).toBe(false);
	});
	test("effort picker keeps its legacy axis and annotation visible at narrow width", () => {
		const lines = renderEffortPicker(
			{ levels: ["low", "medium", "high", "xhigh", "max", "ultracode"], current: "medium", selected: 1 },
			67,
			theme,
		).map(stripAnsi);
		expect(lines.join("\n")).toContain("Faster");
		expect(lines.join("\n")).toContain("Smarter");
		expect(lines.join("\n")).toContain("xhigh +");
		expect(lines.join("\n")).toContain("workflows");
		expect(lines.every((line) => line.length <= 67)).toBe(true);
	});
	test("skill picker lists skills with highlight", () => {
		const lines = renderSkillPicker(
			{
				skills: [
					{ name: "git", description: "commit helpers" },
					{ name: "web", description: "search tools" },
				],
				selected: 1,
			},
			W,
			theme,
		);
		const text = lines.map(stripAnsi).join("\n");
		expect(text).toContain("Skills");
		expect(text).toContain("/git");
		expect(text).toContain("❯ /web");
	});
	test("skill picker wraps long descriptions without overflowing terminal width", () => {
		const width = 36;
		const lines = renderSkillPicker(
			{
				skills: [
					{
						name: "long-skill-name",
						description:
							"A deliberately long description that must continue on another terminal row.",
					},
				],
				selected: 0,
			},
			width,
			theme,
		);
		const plain = lines.map(stripAnsi);
		expect(plain.length).toBeGreaterThan(2);
		expect(plain.join(" ")).toContain("another terminal row");
		expect(plain.every((line) => line.length <= width)).toBe(true);
	});
	test("skill picker windows long lists and keeps navigation help visible", () => {
		const lines = renderSkillPicker(
			{
				skills: Array.from({ length: 12 }, (_, index) => ({
					name: `skill-${index}`,
					description: `description ${index} ${"long ".repeat(8)}`,
				})),
				selected: 6,
			},
			40,
			theme,
			8,
		);
		const text = lines.map(stripAnsi).join("\n");
		expect(lines.length).toBeLessThanOrEqual(8);
		expect(text).toContain("/skill-6");
		expect(text).toContain("Enter to run");
		expect(text).toMatch(/[↑↓] \d+ more/);
		expect(lines.every((line) => stripAnsi(line).length <= 40)).toBe(true);
	});
	test("theme picker lists themes with current marker", () => {
		const lines = renderThemePicker(
			{
				names: themeNames(),
				current: theme.name,
				selected: 0,
			},
			W,
			theme,
		);
		const text = lines.map(stripAnsi).join("\n");
		expect(text).toContain("Theme · current");
		expect(text).toContain("(current)");
		expect(text).toContain(theme.name);
	});
	test("theme picker previews the selected theme's own colours", () => {
		// selected index 1: the preview box must be painted with THAT theme's
		// palette (its name shows in the sample), not the caller's theme.
		const names = themeNames();
		const other = names[1] ?? names[0]!;
		const lines = renderThemePicker(
			{
				names,
				current: names[0]!,
				selected: 1,
			},
			W,
			theme,
		);
		const text = lines.map(stripAnsi).join("\n");
		expect(text).toContain(other);
		// The sample re-paints with the preview theme's header colour.
		const sampleTheme = getTheme(other);
		expect(lines.join("\n")).toContain(colorToAnsi(sampleTheme.header));
	});
	test("model picker shows the selected model detail panel", () => {
		const lines = renderModelPicker(
			{
				models: ["deepseek/deepseek-chat", "openai/gpt-4o"],
				current: "deepseek/deepseek-chat",
				query: "",
				selected: 1,
			},
			W,
			theme,
		);
		const text = lines.map(stripAnsi).join("\n");
		expect(text).toContain("openai");
		expect(text).toMatch(/key configured|no key/);
		expect(text).toContain("live test");
	});
	test("model picker renders the live test result when present", () => {
		const lines = renderModelPicker(
			{
				models: ["deepseek/deepseek-chat"],
				current: "deepseek/deepseek-chat",
				query: "",
				selected: 0,
				test: "I'm DeepSeek V4 Flash, a chat model. Ready!",
			},
			W,
			theme,
		);
		const text = lines.map(stripAnsi).join("\n");
		expect(text).toContain("I'm DeepSeek V4 Flash");
	});
	// Regression: the live "t" ping is a ~15s async round-trip the user can
	// outrun by arrowing to a different model and pressing "t" again before the
	// first reply resolves. A stale reply for a model no longer selected must
	// never render as if it described the currently highlighted model.
	test("model picker HIDES a stale test result left over from a different model", () => {
		const lines = renderModelPicker(
			{
				models: ["deepseek/deepseek-chat", "openai/gpt-4o"],
				current: "deepseek/deepseek-chat",
				query: "",
				selected: 1, // cursor has moved to gpt-4o...
				test: "I'm DeepSeek V4 Flash, a chat model. Ready!", // ...but this reply is deepseek's
				testFor: "deepseek/deepseek-chat",
			},
			W,
			theme,
		);
		const text = lines.map(stripAnsi).join("\n");
		expect(text).not.toContain("I'm DeepSeek V4 Flash");
	});
	test("model picker SHOWS the test result once testFor matches the selected model", () => {
		const lines = renderModelPicker(
			{
				models: ["deepseek/deepseek-chat", "openai/gpt-4o"],
				current: "deepseek/deepseek-chat",
				query: "",
				selected: 1,
				test: "I'm GPT-4o, ready to help.",
				testFor: "openai/gpt-4o",
			},
			W,
			theme,
		);
		const text = lines.map(stripAnsi).join("\n");
		expect(text).toContain("I'm GPT-4o");
	});
	test("help panel shows tabs and intro on tab 0", () => {
		const lines = renderHelpPanel(
			{
				data: {
					intro: ["Nakata is a terminal agent."],
					shortcuts: ["esc interrupts"],
					sections: [
						{ id: "general", label: "General", commands: [] },
						{ id: "commands", label: "Commands", commands: [] },
						{ id: "custom", label: "Custom commands", commands: [] },
					],
					resolve: () => {},
				} as import("./shared/help-panel.ts").HelpPanelData,
				tab: 0,
				selected: 0,
			},
			W,
			24,
			theme,
		);
		const text = lines.map(stripAnsi).join("\n");
		expect(text).toContain("Help");
		expect(text).toContain("General");
		expect(text).toContain("Nakata is a terminal agent.");
	});
	test("help shortcuts wrap their three columns without clipping labels", () => {
		const lines = renderHelpPanel(
			{
				data: {
					intro: [],
					shortcuts: ["  / for commands        ↑/↓ prompt history       Ctrl+P fold thinking"],
					sections: [],
					resolve: () => {},
				} as import("./shared/help-panel.ts").HelpPanelData,
				tab: 0,
				selected: 0,
			},
			67,
			24,
			theme,
		).map(stripAnsi);
		expect(lines.join("\n")).toContain("Ctrl+P fold");
		expect(lines.join("\n")).toContain("thinking");
		expect(lines.every((line) => line.length <= 67)).toBe(true);
	});
	test("help intro wraps instead of being clipped", () => {
		const lines = renderHelpPanel(
			{
				data: {
					intro: ["  Nakata understands your codebase, makes edits with your permission, and"],
					shortcuts: [],
					sections: [],
					resolve: () => {},
				} as import("./shared/help-panel.ts").HelpPanelData,
				tab: 0,
				selected: 0,
			},
			65,
			24,
			theme,
		).map(stripAnsi);
		expect(lines.join(" ")).toContain("permission, and");
		expect(lines.every((line) => line.length <= 65)).toBe(true);
	});
	test("help command tab has a blank paragraph before the list and a highlighted name", () => {
		const lines = renderHelpPanel(
			{
				data: {
					intro: [],
					shortcuts: [],
					sections: [
						{ id: "general", label: "General", commands: [] },
						{
							id: "commands",
							label: "Commands",
							commands: [
								{ name: "status", ui: "direct", source: "builtin", description: "Show session status" },
								{ name: "clear", ui: "direct", source: "builtin", description: "Clear context" },
							],
						},
						{ id: "custom", label: "Custom commands", commands: [] },
					],
					resolve: () => {},
				} as import("./shared/help-panel.ts").HelpPanelData,
				tab: 2,
				selected: 0,
			},
			W,
			24,
			theme,
		);
		// Blank paragraph between the tab line and the command list.
		expect(lines[1]).toBe("");
		// Command name is painted in the header hue (bold accent), not plain.
		const statusRow = lines.find((l) => stripAnsi(l).includes("/status"))!;
		expect(statusRow).toContain("\x1b[1m");
		expect(stripAnsi(statusRow)).toContain("/status");
		// Narrow viewport (<48): description wraps onto its own indented line.
		expect(lines.some((l) => stripAnsi(l).includes("Show session status"))).toBe(true);
	});
	test("session picker lists sessions", () => {
		const lines = renderSessionPicker(
			{
				sessions: [
					{ id: "abc123", label: "#1 · abc123" },
					{ id: "def456", label: "#2 · def456" },
				],
				selected: 0,
			},
			W,
			theme,
		);
		const text = lines.map(stripAnsi).join("\n");
		// Two-pane resume panel: title bar + the parsed session label in the list.
		expect(text).toContain("Resume session");
		expect(text).toContain("#1 · abc123");
	});
	test("session picker detail shows first, end, and recap in recovery order", () => {
		const lines = renderSessionPicker(
			{
				sessions: [
					{
						id: "abc123",
						label: "first request",
						lastContent: "last assistant answer",
						recap: "Last request: fix sessions\nLast reply: done",
						detailLoaded: true,
					},
				],
				selected: 0,
			},
			W,
			theme,
		);
		const text = lines.map(stripAnsi).join("\n");
		const first = text.indexOf("First message");
		const end = text.indexOf("End · last");
		const recap = text.indexOf("Recap");
		expect(first).toBeGreaterThanOrEqual(0);
		expect(end).toBeGreaterThan(first);
		expect(recap).toBeGreaterThan(end);
		expect(text).toContain("last assistant");
		expect(text).toContain("answer");
		expect(text).toContain("Last reply: done");
	});

	test("session picker shows work-state lines above the list", () => {
		const lines = renderSessionPicker(
			{
				sessions: [{ id: "abc123", label: "#1 · abc123" }],
				selected: 0,
				workState: ["Objective: Build X", "Next move: verify"],
			},
			W,
			theme,
		);
		const text = lines.map(stripAnsi).join("\n");
		// Work-state lines render above the list (verbatim, no "Work state:" label).
		expect(text).toContain("Objective: Build X");
		expect(text).toContain("Next move: verify");
		expect(text).toContain("#1 · abc123");
	});

	describe("wire presence band", () => {
		test("renders online peers with a live status dot", () => {
			const lines = renderWirePresence(
				[
					{ id: "019fe32d", hostname: "hermes", client: "opencode", status: "online", live: "idle" },
					{ id: "019fe145", hostname: "", client: "orion", status: "online", live: "tool:read_file" },
				],
				W,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("hermes");
			expect(text).toContain("read_file");
			expect(text).toContain("opencode");
			expect(text).toContain("orion");
		});
		test("returns empty when no agents", () => {
			expect(renderWirePresence([], W, theme)).toEqual([]);
		});

		test("shows offline peers dimmed with a hollow dot", () => {
			const lines = renderWirePresence(
				[{ id: "019fce02", hostname: "", status: "offline", live: "" }],
				W,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("peer:019fce");
			expect(text).toContain("offline");
		});

		test("unnamed peers carry their public-key fingerprint", () => {
			const lines = renderWirePresence(
				[
					{ id: "019fec03", hostname: "", publicKey: "941cae30", status: "online", live: "idle" },
					{ id: "019fec04", hostname: "", publicKey: "7af7f3cd", status: "online", live: "idle" },
				],
				W,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			// Two hostname-less listeners must not read as identical peers.
			expect(text).toContain("peer:019fec03·941cae30");
			expect(text).toContain("peer:019fec04·7af7f3cd");
		});

		test("renders a bordered box with a peer count header", () => {
			const lines = renderWirePresence(
				[
					{ id: "019fe32d", hostname: "hermes", client: "opencode", status: "online", live: "idle" },
					{ id: "019fe145", hostname: "svelka", client: "orion", status: "online", live: "thinking" },
				],
				W,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("╭");
			expect(text).toContain("╰");
			expect(text).toContain("peers (2)");
			expect(text).toContain("hermes");
			expect(text).toContain("svelka [orion] thinking");
		});

		test("peer dock fingerprints unnamed listeners too", () => {
			const lines = renderWireDock(
				[{ id: "019fec03", hostname: "", publicKey: "941cae30", status: "online", live: "idle" }],
				W,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("peer:019fec03·941cae30");
		});

		test("uses a compact trigger when the dock is closed", () => {
			const lines = renderWirePresenceBadge(
				[{ id: "019fe32d", hostname: "hermes", status: "online", live: "idle" }],
				W,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(lines).toHaveLength(1);
			expect(text).toContain("1 online");
			expect(text).toContain("Alt+P open");
		});

		test("renders the dock with online peers before offline peers", () => {
			const lines = renderWireDock(
				[
					{ id: "offline1", hostname: "old-peer", client: "orion", status: "offline", live: "" },
					{ id: "online1", hostname: "hermes", client: "opencode", status: "online", live: "thinking" },
				],
				32,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text.indexOf("hermes")).toBeLessThan(text.indexOf("old-peer"));
			expect(text).toContain("WIRE FLEET");
			expect(text).toContain("● 1 online  ○ 1 away");
			expect(text).toContain("hermes");
			expect(text).toContain("THINKING");
			expect(text).toContain("old-peer");
			expect(text).toContain("OFFLINE");
				expect(text).not.toContain("╭");
				expect(text).not.toContain("╰");
				expect(text).not.toContain("│");
			expect(lines.every((line) => ansiVisibleWidth(line) === 32)).toBe(true);
		});
	});

	describe("wire picker", () => {
		const peers = [
			{ id: "019fe145", hostname: "svelka", live: "idle" },
			{ id: "019fe31f", hostname: "hermes", live: "thinking" },
		];
		test("lists live peers with activity tag", () => {
			const lines = renderWirePicker({ peers, selected: 0 }, W, theme);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("svelka");
			expect(text).toContain("hermes");
			expect(text).toContain("thinking");
		});
		test("marks the selected row", () => {
			const lines = renderWirePicker({ peers, selected: 1 }, W, theme);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("❯ hermes");
			expect(text).not.toContain("❯ svelka");
		});
		test("shows empty state when no peers", () => {
			const lines = renderWirePicker({ peers: [], selected: 0 }, W, theme);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("No live peers.");
		});
		test("renders the picker client label", () => {
			const lines = renderWirePicker(
				{ peers: [{ id: "peer1", hostname: "hermes", client: "opencode", live: "thinking" }], selected: 0 },
				W,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("hermes  [opencode]");
		});
	});

	describe("permission prompt", () => {
		test("keeps the destructive tail visible when permission detail exceeds the panel", () => {
			const detail = Array.from({ length: 30 }, (_, index) =>
				index === 29 ? "rm -rf /dangerous-tail" : `safe line ${index + 1}`,
			).join("\n");
			const plain = renderPermission(
				{ toolName: "Bash", detail, resolve: () => {} },
				60,
				theme,
				0,
				14,
			).map(stripAnsi);
			expect(plain).toHaveLength(14);
			expect(plain.join("\n")).toContain("safe line 1");
			expect(plain.join("\n")).toContain("rm -rf /dangerous-tail");
			expect(plain.join("\n")).toContain("lines omitted");
			expect(plain.join("\n")).toContain("Yes, allow once");
			expect(plain.join("\n")).toContain("No, deny");
		});

		test("permission input formatting preserves a long suffix instead of silently slicing it", () => {
			const detail = formatPermissionDetail({
				command: `${"echo safe; ".repeat(20_000)}rm -rf /dangerous-tail`,
			});
			expect(detail).toContain("rm -rf /dangerous-tail");
			expect(detail).toContain("characters omitted");
		});

		test("renders tool name, detail and allow/deny hints", () => {
			const lines = renderPermission(
				{
					toolName: "Bash",
					detail: "rm -rf /tmp/x",
					resolve: () => {},
				},
				W,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("Bash");
			expect(text).toContain("rm -rf /tmp/x");
			expect(text).toContain("Yes, allow once");
			expect(text).toContain("No, deny");
		});
		test("matches the old yellow permission bar without a side box", () => {
			const plain = renderPermission(
				{
					toolName: "Bash",
					detail: "echo one\necho two",
					resolve: () => {},
				},
				60,
				theme,
				0,
			).map(stripAnsi);
			expect(plain[0]).toBe("─".repeat(60));
			expect(plain[1]).toBe("Permission required: Bash");
			expect(plain).toContain("❯ [1] Yes, allow once");
			expect(plain.at(-1)).toBe("─".repeat(60));
		});
	});

	describe("question prompt", () => {
		test("long question keeps the selected answer and controls visible", () => {
			const state = createQuestionState({
				question: "Why is this happening? ".repeat(100),
				options: [{ label: "Yes" }, { label: "No" }],
				multiSelect: false,
				resolve: () => {},
			});
			const plain = renderQuestion(state, 60, theme, 12).map(stripAnsi).join("\n");
			expect(plain).toContain("Why is this happening?");
			expect(plain).toContain("❯ 1. Yes");
			expect(plain).toContain("Enter choose");
		});

		test("narrow panel keeps the start of a long selected answer and controls", () => {
			const state = createQuestionState({
				question: "Why is this happening? ".repeat(100),
				options: [{ label: "Yes" }, { label: "No ".repeat(30) }],
				multiSelect: false,
				resolve: () => {},
			});
			state.index = 1;
			for (const height of [5, 8, 12]) {
				const plain = renderQuestion(state, 20, theme, height).map(stripAnsi).join("\n");
				expect(plain).toContain("Why is this");
				expect(plain).toContain("❯ 2. No");
				expect(plain).toContain("Enter");
			}
		});

		test("long question header stays within the terminal width", () => {
			const state = createQuestionState({
				header: "H".repeat(4_000),
				question: "Choose one",
				options: [{ label: "Yes" }],
				multiSelect: false,
				resolve: () => {},
			});
			const lines = renderQuestion(state, 20, theme, 12).map(stripAnsi);
			expect(lines.every((line) => line.length <= 20)).toBe(true);
			expect(lines.join("\n")).toContain("Choose one");
			expect(lines.join("\n")).toContain("❯ 1. Yes");
		});

		test("question stays visible in a completed turn with noisy tool output", () => {
			const question = createQuestionState({
				question: "Choose a direction. ".repeat(100),
				options: [{ label: "Continue" }, { label: "Stop" }],
				multiSelect: false,
				resolve: () => {},
			});
			const lines = renderView(
				{
					rows: [row({ kind: "tool", name: "Bash", preview: "git diff", content: "usage: git diff\n".repeat(100), status: "complete" })],
					hiddenRows: 0,
					input: "",
					cursor: 0,
					busy: false,
					modelName: "mock-model",
					cwd: "/tmp",
					question,
					turnSummary: { label: "Completed", tone: "ok", elapsedMs: 324_900, tokens: { input: 1_325_500, output: 22_100 } },
				},
				{ width: 80, height: 24, theme },
			).map(stripAnsi);
			const plain = lines.join("\n");
			expect(lines).toHaveLength(24);
			expect(plain).toContain("Choose a direction.");
			expect(plain).toContain("❯ 1. Continue");
			expect(plain).toContain("Enter choose");
		});

		test("windows long option lists around the selected AskUserQuestion row", () => {
			const state = createQuestionState({
				question: "Pick the exact target",
				options: Array.from({ length: 24 }, (_, index) => ({
					label: `Option ${index + 1}`,
					description: `description ${index + 1}`,
				})),
				multiSelect: false,
				resolve: () => {},
			});
			state.index = 20;
			const plain = renderQuestion(state, 60, theme, 12).map(stripAnsi);
			expect(plain.length).toBeLessThanOrEqual(12);
			expect(plain.join("\n")).toContain("❯ 21. Option 21");
			expect(plain.join("\n")).toContain("more");
			expect(plain.join("\n")).toContain("Enter choose");
		});

		test("renders question and numbered options", () => {
			const lines = renderQuestion(
				createQuestionState({
					question: "Hangi model?",
					options: [
						{ label: "nakata-pro" },
						{ label: "nakata" },
						{ label: "flux" },
					],
					multiSelect: false,
					resolve: () => {},
				}),
				W,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("Hangi model?");
			expect(text).toContain("1. nakata-pro");
			expect(text).toContain("2. nakata");
			expect(text).toContain("3. flux");
			expect(text).toContain("Enter choose");
		});

		test("wraps over-long option labels to width", () => {
			const lines = renderQuestion(
				createQuestionState({
					question: "Seç",
					options: [{ label: "x".repeat(200) }],
					multiSelect: false,
					resolve: () => {},
				}),
				40,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("1. xxxx");
			expect(lines.every((line) => stripAnsi(line).length <= 40)).toBe(true);
		});

		test("renders the selected option preview in the legacy nested round box", () => {
			const lines = renderQuestion(
				createQuestionState({
					question: "Yön?",
					options: [{ label: "Birebir", preview: "preview body" }],
					multiSelect: false,
					resolve: () => {},
				}),
				60,
				theme,
			).map(stripAnsi);
			expect(lines).toContain(` ╭${"─".repeat(56)}╮`);
			expect(lines.some((line) => line.includes("preview body"))).toBe(true);
			expect(lines.at(-1)).toBe(` ╰${"─".repeat(56)}╯`);
		});
	});

	describe("wire inbox", () => {
		test("renders buffered messages", () => {
			const lines = renderWireInbox(
				{
					messages: [
						{ kind: "ask", from: "019fe145", text: "merhaba" },
						{ kind: "share", from: "019fe31f", text: "bulgu: X" },
					],
				},
				100,
				30,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("Wire Inbox");
			expect(text).toContain("ask");
			expect(text).toContain("merhaba");
			expect(text).toContain("share");
		});
		test("shows empty state", () => {
			const lines = renderWireInbox({ messages: [] }, 100, 30, theme);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("(empty)");
		});
	});

	describe("btw overlay", () => {
		test("renders a markdown response and close controls", () => {
			const lines = renderBtwOverlay(
				{
					question: "What changed?",
					status: "done",
					response: "**Two** things changed.",
					scroll: 0,
				},
				100,
				30,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("/btw");
			expect(text).toContain("Two things changed.");
			expect(text).toContain("Esc close");
		});

		test("answer overlay renders the model response with a header", () => {
			const lines = renderAnswerOverlay(
				{ text: "**Done** the refactor.", scroll: 0 },
				100,
				30,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("Model response");
			expect(text).toContain("Done the refactor.");
			expect(text).toContain("Esc close");
		});

		test("answer overlay scrolls long responses past the visible window", () => {
			const long = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n");
			const height = 12;
			const top = renderAnswerOverlay({ text: long, scroll: 0 }, 100, height, theme);
			const topText = top.map(stripAnsi).join("\n");
			expect(topText).toContain("line 1");
			expect(topText).not.toContain("line 40");

			const scrolled = renderAnswerOverlay({ text: long, scroll: 1000 }, 100, height, theme);
			const scrolledText = scrolled.map(stripAnsi).join("\n");
			expect(scrolledText).toContain("line 40");
			expect(scrolledText).not.toContain("line 1");
		});

		test("answer overlay shows up via renderView when answerOverlay is set", () => {
			const lines = renderView(
				{
					rows: [],
					hiddenRows: 0,
					input: "",
					cursor: 0,
					busy: false,
					modelName: "m",
					cwd: "/tmp",
					answerOverlay: { text: "hello from overlay", scroll: 0 },
				},
				{ width: 100, height: 24, theme },
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("Model response");
			expect(text).toContain("hello from overlay");
		});
	});

	describe("reverse search overlay", () => {
		test("renders title, query line and footer", () => {
			const lines = renderReverseSearch(
				{ query: "", results: ["git commit", "git push"], selected: 0 },
				60,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("Reverse search (Ctrl+R)");
			expect(text).toContain("Type to search history");
			expect(text).toContain("git commit");
			expect(text).toContain("git push");
			expect(text).toContain("↑/↓ move · Enter use · Esc close");
		});

		test("shows the query and match count", () => {
			const lines = renderReverseSearch(
				{ query: "git", results: ["git commit", "git push"], selected: 0 },
				60,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("› git");
			expect(text).toContain("2 matches");
		});

		test("highlights the selected row and shows the empty state", () => {
			const lines = renderReverseSearch(
				{ query: "zzz", results: [], selected: 0 },
				60,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain('No history entries match "zzz"');
			const selected = renderReverseSearch(
				{ query: "", results: ["first", "second"], selected: 1 },
				60,
				theme,
			);
			const plain = selected.map(stripAnsi);
			expect(plain.some((line) => line.includes("❯ second"))).toBe(true);
			expect(selected.join("\n")).toContain("\x1b[");
		});
	});

	describe("diff viewer", () => {
		test("controller and renderer share the same last visible page", () => {
			const diff = Array.from({ length: 100 }, (_, index) => `line ${index + 1}`).join("\n");
			expect(diffViewerMaxScroll(diff, 10)).toBe(93);
			const plain = renderDiffViewer(
				{ diff, scroll: diffViewerMaxScroll(diff, 10), lastG: false },
				80,
				10,
				theme,
			).map(stripAnsi);
			expect(plain.at(-1)).toContain("94-100 / 100");
		});

		test("renders header and diff lines with line numbers", () => {
			const lines = renderDiffViewer(
				{ diff: "@@ -1,1 +1,1 @@\n-old line\n+new line", scroll: 0, lastG: false },
				100,
				30,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("git diff");
			expect(text).toContain("old line");
			expect(text).toContain("new line");
		});
		test("added + lines are painted in the vivid diff green", () => {
			const addFg = colorToAnsi(diffAddFg(theme));
			const lines = renderDiffViewer(
				{ diff: "+added\n-removed", scroll: 0, lastG: false },
				100,
				30,
				theme,
			);
			expect(lines.some((line) => stripAnsi(line).trimEnd().endsWith("+added") && line.includes(addFg))).toBe(true);
			expect(lines.some((line) => stripAnsi(line).trimEnd().endsWith("-removed") && line.includes(addFg))).toBe(false);
		});
		test("honours scroll offset", () => {
			const diff = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n");
			const lines = renderDiffViewer(
				{ diff, scroll: 20, lastG: false },
				100,
				30,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("line 20");
			expect(text).not.toContain("line 0");
		});
		test("long lines stay on one row so the scroll footer remains visible", () => {
			const lines = renderDiffViewer(
				{ diff: `+${"x".repeat(200)}\ncontext`, scroll: 0, lastG: false },
				40,
				12,
				theme,
			);
			expect(lines.length).toBeLessThanOrEqual(12);
			expect(lines.every((line) => stripAnsi(line).length <= 40)).toBe(true);
			expect(stripAnsi(lines.at(-1)!)).toContain("/ 2");
		});
		test("shows empty state", () => {
			const lines = renderDiffViewer(
				{ diff: "(no diff)", scroll: 0, lastG: false },
				100,
				30,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("(no diff)");
		});
	});

	describe("fleet group card", () => {
		const FW = 100;
const THEME_OK_ANSI = colorToAnsi(theme.toolOk);
const THEME_ERR_ANSI = colorToAnsi(theme.toolError);
		test("renders header and running worker with activity", () => {
			const lines = renderFleetGroup(
				{
					id: "fleet-1",
					label: "⚡ zeus",
					workers: [
						{
							index: 0,
							workerType: "zeus",
							task: "audit the auth flow",
							phase: "running",
							activity: "reading src/auth.ts",
						},
					],
				},
				FW,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("⚡ zeus");
			expect(text).toContain("⚡ zeus  audit the auth flow");
			expect(text).toContain("reading src/auth.ts");
		});

		test("done worker shows elapsed, tokens and summary", () => {
			const lines = renderFleetGroup(
				{
					id: "fleet-2",
					label: "🚀 fleet",
					workers: [
						{
							index: 0,
							workerType: "fleet",
							task: "find the bug",
							phase: "done",
							elapsedMs: 90_000,
							tokens: { input: 1200, output: 300 },
							summary: "root cause is the missing check",
							confidence: 87,
						},
					],
				},
				FW,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("✓ fleet  find the bug");
			expect(text).toContain("1m 30s");
			expect(text).toContain("1.5k tokens");
			expect(text).toContain("root cause is the missing check (87%)");
		});

		test("error worker shows ✗", () => {
			const lines = renderFleetGroup(
				{
					id: "fleet-3",
					label: "👾 agent",
					workers: [
						{
							index: 0,
							workerType: "agent",
							task: "spawn",
							phase: "error",
						},
					],
				},
				FW,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("✗ agent  spawn");
			});

		test("sealed fleet card renders bold header + green ✓ / red ✗ icons", () => {
			const seal = [
				"● ⚡ zeus",
				"  ✓ scout  audit the auth flow  1.5s · ↓ 1.5k tokens",
				"      auth flow looks solid (90%)",
				"  ✗ reader  provider 429",
			].join("\n");
			const lines = renderFleetSeal(seal, FW, theme);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("● ⚡ zeus");
			expect(text).toContain("✓ scout");
			expect(text).toContain("✗ reader");
			// Colour evidence: the ✓ line is painted with toolOk, ✗ with
			// toolError, and the header carries bold.
			const okLine = lines.find((l) => stripAnsi(l).includes("✓ scout"))!;
			const errLine = lines.find((l) => stripAnsi(l).includes("✗ reader"))!;
			expect(okLine).toContain(THEME_OK_ANSI);
			expect(errLine).toContain(THEME_ERR_ANSI);
			expect(lines[1]).toContain("\u001b[1m");
		});

			test("focused worker shows ◀ marker and its output tail in a box", () => {
			const lines = renderFleetGroup(
				{
					id: "fleet-4",
					label: "⚡ zeus",
					workers: [
						{
							index: 0,
							workerType: "zeus",
							task: "audit the auth flow",
							phase: "running",
							activity: "reading src/auth.ts",
							outputTail: "line1\nline2\nline3",
						},
					],
				},
				FW,
				theme,
				0,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("◀");
			expect(text).toContain("┌");
			expect(text).toContain("└");
			expect(text).toContain("line1");
			expect(text).toContain("line3");
			});

			test("unfocused running worker suppresses activityLog when another is focused", () => {
			const lines = renderFleetGroup(
				{
					id: "fleet-5",
					label: "🚀 fleet",
					workers: [
						{
							index: 0,
							workerType: "fleet",
							task: "task a",
							phase: "running",
							activity: "act a",
							activityLog: ["old a1", "old a2"],
						},
						{
							index: 1,
							workerType: "fleet",
							task: "task b",
							phase: "running",
							activity: "act b",
							outputTail: "b1\nb2",
						},
					],
				},
				FW,
				theme,
				1,
			);
			const text = lines.map(stripAnsi).join("\n");
			// focused worker (index 1) shows its tail
			expect(text).toContain("b1");
			expect(text).toContain("b2");
			// unfocused worker (index 0) suppresses its activityLog
			expect(text).not.toContain("old a1");
			expect(text).not.toContain("old a2");
			});
			});

	describe("whatsapp setup overlay", () => {
		test("form step shows country codes and phone field", () => {
			const lines = renderWhatsAppSetup(
				{
					step: "form",
					cc: "90",
					number: "5551234567",
					field: 0,
					quickSel: 0,
					qr: "",
					status: "",
					error: "",
				},
				W,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("WhatsApp Setup");
			expect(text).toContain("Turkey");
			expect(text).toContain("+90");
			expect(text).toContain("Phone number");
		});

		test("form wraps every row to the terminal width and paints the selected country band", () => {
			const width = 40;
			const lines = renderWhatsAppSetup(
				{
					step: "form",
					cc: "90",
					number: "5551234567",
					field: 0,
					quickSel: 0,
					qr: "",
					status: "",
					error: "",
				},
				width,
				theme,
			);
			expect(lines.map(stripAnsi).every((line) => line.length <= width)).toBe(true);
			expect(lines.some((line) => line.includes("\x1b[48;2;"))).toBe(true);
		});

		test("pairing step shows QR status", () => {
			const lines = renderWhatsAppSetup(
				{
					step: "pairing",
					cc: "90",
					number: "",
					field: 0,
					quickSel: 0,
					qr: "",
					status: "Opening WhatsApp socket…",
					error: "",
				},
				W,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("WhatsApp · Pairing");
			expect(text).toContain("Generating QR…");
		});

		test("done step shows success", () => {
			const lines = renderWhatsAppSetup(
				{
					step: "done",
					cc: "90",
					number: "",
					field: 0,
					quickSel: 0,
					qr: "",
					status: "Connected.",
					error: "",
				},
				W,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("connected and installed");
		});
	});

	describe("session panel", () => {
		const panel = {
			sessions: [
				{ id: "abc123", seq: 1, mtimeMs: 1_700_000_000_000, firstUserLine: "fix the auth bug" },
				{ id: "def456", seq: 2, mtimeMs: 1_700_000_100_000, firstUserLine: "add wire presence" },
			],
			index: 0,
			filter: "",
			filtering: false,
			confirmDelete: null,
			detail: null,
			detailLoading: null,
		};
		test("renders title bar and session list", () => {
			const lines = renderSessionPanel(panel, 100, 30, theme);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("Sessions");
			expect(text).toContain("#1");
			expect(text).toContain("fix the auth bug");
			expect(text).toContain("#2");
			expect(text).toContain("add wire presence");
		});
		test("shows detail pane when loaded", () => {
			const lines = renderSessionPanel(
				{
					...panel,
					detail: {
						id: "abc123",
						count: 42,
						userCount: 10,
						assistantCount: 20,
						toolCount: 12,
						title: "Auth fix",
						firstContent: "first user message",
						lastContent: "last user or assistant message",
						recap: "Last request: fix sessions\nLast reply: done",
						openedAt: 1_700_000_000_000,
						closedAt: 1_700_000_060_000,
						lastSeenAt: 1_700_000_060_000,
						closeEstimated: false,
						lastOutputs: ["last assistant output"],
						truncated: false,
					},
				},
				100,
				30,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("Session Detail");
			expect(text).toContain("End · last message");
			expect(text).toContain("Recap");
			expect(text).toContain("Closed:");
			expect(text).toContain("Messages: 42");
			expect(text).toContain("20 assistant · 10 user · 12 tool");
			expect(text).toContain("last user or assistant message");
			expect(text).toContain("Last reply: done");
		});
		test("filters by query", () => {
			const lines = renderSessionPanel(
				{ ...panel, filter: "wire", index: 0 },
				100,
				30,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("add wire presence");
			expect(text).not.toContain("fix the auth bug");
		});
		test("empty filter results show a zero page instead of 1/0", () => {
			const lines = renderSessionPanel(
				{ ...panel, filter: "no-match", index: 0 },
				100,
				30,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("0 of 2 · 0/0");
			expect(text).not.toContain("1/0");
		});
		test("shows delete confirmation", () => {
			const lines = renderSessionPanel(
				{ ...panel, confirmDelete: "abc123" },
				100,
				30,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("Delete session abc123? (y/N)");
		});
	});

	describe("insights panel", () => {
		const base = {
			tab: "status" as const,
			range: "all" as const,
			statsView: "overview" as const,
			focus: "tabs" as const,
			copyNote: "",
			version: "0.0.0-test",
			cwd: "/tmp/project",
			sessionId: "session-test",
			model: "deepseek-v4-pro",
			provider: "deepseek",
			permissionMode: "default",
			toolCount: 42,
			commandCount: 18,
			mcpConnected: 1,
			mcpDeferred: 0,
			mcpConnectedNames: ["filesystem"],
			mcpDeferredNames: [],
			diagnostics: [],
			usage: {
				input: 1000,
				output: 500,
				cacheHit: 200,
				cacheMiss: 300,
				turns: 7,
				costUsd: 0.0123,
				apiDurationMs: 45_000,
				codeChanges: { files: 3, added: 40, removed: 5 },
			},
			activity: {
				lifetime: 10_000,
				peak: 2_000,
				streak: 3,
				bestStreak: 5,
				longestTaskMs: 120_000,
				daily: new Map([["2026-08-01", 1000], ["2026-08-02", 2000]]),
				dailyCost: new Map([["2026-08-01", 0.01]]),
			},
			durationMs: 3_600_000,
			durationTruncated: false,
			projectSessions: 9,
			recentCost: { today: 0.01, week: 0.02, month: 0.03 },
			planUsage: { state: "none" } as const,
		};
		test("renders tab bar and status facts", () => {
			const lines = renderInsightsPanel(base, 100, theme);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("Status");
			expect(text).toContain("deepseek-v4-pro");
			expect(text).toContain("filesystem");
			expect(text).toContain("/tmp/project");
			expect(text).toContain("session-test");
			expect(text).toContain("✓ OK");
		});
		test("usage tab shows cost, duration and code changes", () => {
			const lines = renderInsightsPanel({ ...base, tab: "usage" }, 100, theme);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("$0.0123");
			expect(text).toContain("3 files, 40 +, 5 -");
			expect(text).toContain("1.0K / 500");
			expect(text).toContain("Total tokens");
			expect(text).toContain("1.5K");
			expect(text).toContain("Recent cost (all sessions)");
		});
		test("stats tab renders calendar and range labels", () => {
			const lines = renderInsightsPanel({ ...base, tab: "stats" }, 100, theme);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("Overview");
			expect(text).toContain("All time");
			expect(text).toContain("10.0K");
			expect(text).toContain("Longest session");
			expect(text).toContain("3d");
			expect(lines.every((line) => stripAnsi(line).length < 100)).toBe(true);
		});
		test("stats models view shows session tokens", () => {
			const lines = renderInsightsPanel(
				{ ...base, tab: "stats", statsView: "models" },
				100,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("Models");
			expect(text).toContain("1.5K");
		});
		test("models view uses real metered model rankings, not a guessed favorite", () => {
			const activity = {
				...base.activity,
				models: new Map([
					["openai/gpt-6", { turns: 3, tokens: 5000 }],
					["anthropic/opus", { turns: 7, tokens: 8000 }],
				]),
			};
			const text = renderInsightsPanel(
				{ ...base, tab: "stats", statsView: "models", activity }, 100, theme,
			).map(stripAnsi).join("\n");
			expect(text).toContain("Favorite model");
			expect(text).toContain("anthropic/opus");
			expect(text).toContain("8.0K measured tokens");
			expect(text).toContain("5.0K tokens / 3 turns");
			expect(text).toContain("older sessions may be missing");
		});

		test("usage shows actual model and last reported context, not a plan quota", () => {
			const text = renderInsightsPanel(
				{ ...base, tab: "usage", usage: { ...base.usage, context: 4096 } },
				100, theme,
			).map(stripAnsi).join("\n");
			expect(text).toContain("Model / provider");
			expect(text).toContain("4.1K tokens");
			expect(text).toContain("auto-compact threshold");
		});

		test("zero monthly cap never renders NaN or Infinity", () => {
			const text = renderInsightsPanel(
				{ ...base, tab: "usage", planUsage: { state: "ready", limit: 0, usage: 0 } },
				100, theme,
			).map(stripAnsi).join("\n");
			expect(text).toContain("zero cap");
			expect(text).not.toContain("Infinity");
			expect(text).not.toContain("NaN");
		});

		test("plan usage ready state renders spend bar", () => {
			const lines = renderInsightsPanel(
				{
					...base,
					tab: "usage",
					planUsage: { state: "ready", limit: 10, usage: 2.5 },
				},
				100,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("$2.50");
			expect(text).toContain("$7.50 left");
		});
		test("plan usage nudges when less than 25% of the cap is left", () => {
			const lines = renderInsightsPanel(
				{ ...base, tab: "usage", planUsage: { state: "ready", limit: 10, usage: 9 } },
				100,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("⚠ Heads up: less than 10% of your monthly cap left");
		});
		test("plan usage stays quiet when enough of the cap remains", () => {
			const lines = renderInsightsPanel(
				{ ...base, tab: "usage", planUsage: { state: "ready", limit: 10, usage: 2.5 } },
				100,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).not.toContain("Heads up");
		});
	});

	describe("image wizard", () => {
		const base = {
			step: "model" as const,
			model: "nakata",
			mode: "t2i" as const,
			stylist: false,
			sel: 0,
			dropInput: "",
			paths: [],
			prompt: "",
			promptCursor: 0,
			aspect: "3:4",
			resolution: "4K",
			settingsRow: 0,
			saveDefault: false,
			status: "",
			error: "",
			enhancing: false,
			assistErr: "",
			deha: null,
			dehaSel: 1,
			refImages: [],
		};
		test("model step lists models", () => {
			const lines = renderImageWizard(base, 100, theme);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("Image Studio");
			expect(text).toContain("Select model");
			expect(text).toContain("Nakata Pro");
			expect(text).toContain("highest quality, 4K");
			expect(text).toContain("Flux");
		});
		test("prompt step shows prompt with cursor", () => {
			const lines = renderImageWizard(
				{ ...base, step: "prompt", prompt: "a red fox", promptCursor: 4 },
				100,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("prompt:");
			expect(text).toContain("a red fox");
		});
		test("settings step shows aspect/resolution/generate", () => {
			const lines = renderImageWizard(
				{ ...base, step: "settings", settingsRow: 0 },
				100,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("Aspect");
			expect(text).toContain("Resolution");
			expect(text).toContain("Generate");
		});
		test("error step shows error and retry hint", () => {
			const lines = renderImageWizard(
				{ ...base, step: "error", error: "Prompt is empty." },
				100,
				theme,
			);
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("Error:");
			expect(text).toContain("Prompt is empty.");
			expect(text).toContain("try again");
		});
	});
});

describe("renderVerdict completion gate", () => {
	test("rejection renders as one error line, passing verdict is silent", () => {
		// Passing verdict → no line at all (quiet — no layout break).
		expect(renderVerdict("All required completion evidence passed.", 80, theme)).toEqual([]);
		expect(renderVerdict(undefined, 80, theme)).toEqual([]);
		// Rejection → one error-coloured line.
		const lines = renderVerdict("ClaimCheck ab12 is REJECT: no evidence.", 80, theme);
		expect(lines.length).toBe(1);
		expect(stripAnsi(lines[0]!)).toContain("REJECT");
		expect(lines[0]).toContain("\x1b[38;2;224;92;92m"); // graphite toolError
	});
	test("long rejection is truncated to one line, never wrapped", () => {
		const long = `ClaimCheck zz9 is REJECT: ${"x".repeat(400)}`;
		const lines = renderVerdict(long, 60, theme);
		expect(lines.length).toBe(1);
		expect(stripAnsi(lines[0]!).length).toBeLessThanOrEqual(61);
		expect(stripAnsi(lines[0]!)).toContain("…");
	});
});

describe("renderTurnSummary (turn-end closing line)", () => {
	const theme = getTheme("graphite");

	test("no summary renders nothing (never an empty status row)", () => {
		expect(renderTurnSummary(null, 80, theme)).toEqual([]);
		expect(renderTurnSummary(undefined, 80, theme)).toEqual([]);
		expect(renderTurnSummary({ label: "   " }, 80, theme)).toEqual([]);
	});

	test("a completed turn is quiet: data only, no success stamp", () => {
		const lines = renderTurnSummary(
			{ label: "Completed", tone: "ok", elapsedMs: 12_400, tokens: { input: 18_200, output: 1_100 } },
			80,
			theme,
		);
		expect(lines).toHaveLength(1);
		const line = stripAnsi(lines[0]!);
		expect(line).not.toContain("✓");
		expect(line).not.toContain("Completed");
		expect(line).toContain("12.4s");
		expect(line).toContain("18.2k in / 1.1k out");
	});

	test("a failed/interrupted turn reads with the error mark", () => {
		const line = stripAnsi(
			renderTurnSummary({ label: "Interrupted", tone: "error", elapsedMs: 2_000 }, 80, theme)[0]!,
		);
		expect(line).toContain("✗ Interrupted");
		expect(line).not.toContain("in /"); // no token figure when none was known
	});

	test("zero tokens are omitted rather than shown as 0 in / 0 out", () => {
		const line = stripAnsi(
			renderTurnSummary({ label: "Done", elapsedMs: 900, tokens: { input: 0, output: 0 } }, 80, theme)[0]!,
		);
		expect(line).toBe("900ms");
	});

	test("stays on one line at any width (truncated, never wrapped)", () => {
		const lines = renderTurnSummary(
			{ label: "Completed", elapsedMs: 3_600_000, tokens: { input: 999_000, output: 123_456 } },
			24,
			theme,
		);
		expect(lines).toHaveLength(1);
		const line = stripAnsi(lines[0]!);
		expect(line.length).toBeLessThanOrEqual(24);
		expect(line).toContain("…");
	});
});

describe("renderActivityBar (historical Pi command rail)", () => {
	const theme = getTheme("graphite");
	test("shows the current concrete command with a status mark (● Bash <cmd> running)", () => {
		// HISTORICAL PARITY (6edb7594): the compact rail names the running tool and
		// its concrete command preview, ending with the lifecycle verb.
		const overlay = {
			visible: true,
			entries: [
				{ id: "cd", name: "Bash", preview: "cd src/runtime", output: "", status: "complete" as const },
				{ id: "rg", name: "Bash", preview: "rg pending .", output: "", status: "live" as const },
			],
		};
		const line = stripAnsi(renderActivityBar(overlay, 60, theme).join("\n"));
		// The rail tracks the LAST entry (the current command).
		expect(line).toContain("rg pending .");
		expect(line).toContain("●"); // live status mark
		expect(line).toContain("running");
		// Never a `$ command` transcript row.
		expect(line).not.toContain("$ rg");
	});
	test("empty overlay renders nothing (transient: no tool running → no rail)", () => {
		expect(renderActivityBar({ visible: true, entries: [] }, 40, theme)).toEqual([]);
		expect(renderActivityBar({ visible: false, entries: [] }, 40, theme)).toEqual([]);
	});
	test("a completed tool shows the done mark, not a live spinner", () => {
		const line = stripAnsi(
			renderActivityBar(
				{ visible: true, entries: [{ id: "x", name: "Bash", preview: "git status", output: "", status: "complete" }] },
				50,
				theme,
			).join("\n"),
		);
		expect(line).toContain("git status");
		expect(line).toContain("✓"); // done mark
	});
});

describe("renderToolOverlay", () => {
	const theme = getTheme("graphite");

	test("WARNING output is yellow without forwarding terminal control sequences", () => {
		const lines = renderToolOverlay({ visible: true, entries: [{
			id: "warn", name: "Bash", status: "live",
			output: "\x1b[2J\x1b[33m▲ [WARNING]\x1b[0m A fetch request failed\nnormal output",
		}] }, 100, theme, 10);
		expect(lines.find((line) => line.includes("[WARNING]"))).toContain(colorToAnsi("ansi:yellow"));
		expect(lines.find((line) => line.includes("normal output"))).not.toContain(colorToAnsi("ansi:yellow"));
		expect(lines.join("\n")).not.toContain("\x1b[2J");
		expect(stripAnsi(lines.join("\n"))).not.toContain("[33m");
	});

	test("hidden or empty overlay renders nothing", () => {
		expect(
			renderToolOverlay({ entries: [], visible: true }, 60, theme, 10),
		).toEqual([]);
		expect(
			renderToolOverlay(
				{ entries: [{ id: "t1", name: "Bash", preview: "ls", output: "", status: "live" }], visible: false },
				60,
				theme,
				10,
			),
		).toEqual([]);
	});

	test("running tool shows header, preview and streamed output", () => {
		const lines = renderToolOverlay(
			{
				visible: true,
				entries: [
					{
						id: "t1",
						name: "Bash",
						preview: "bun test src/tui2/view.test.ts",
						output: "  1 pass\n  0 fail",
						status: "live",
					},
				],
			},
			60,
			theme,
			10,
		);
		const text = lines.map(stripAnsi).join("\n");
		expect(text).toContain("●");
		expect(text).toContain("Bash");
		expect(text).toContain("bun test src/tui2/view.test.ts");
		expect(text).toContain("(running)");
		expect(text).toContain("1 pass");
		expect(text).toContain("0 fail");
		expect(lines[0]).toContain("\x1b[48;2;68;68;76m");
		expect(text).toMatch(/[├└]/);
		expect(lines.every((line) => ansiVisibleWidth(line) <= 60)).toBe(true);
	});

	test("live overlay uses the theme assistant surface instead of a fixed dark band", () => {
		const lines = renderToolOverlay(
			{
				visible: true,
				entries: [{ id: "live", name: "Bash", output: "stream", status: "live" }],
			},
			60,
			theme,
			10,
		);
		expect(lines[0]).toContain("\x1b[48;2;68;68;76m");
		expect(lines[0]).not.toContain("\x1b[48;2;20;20;20m");
	});

	test("batch renders as one continuous band, each entry once", () => {
		const lines = renderToolOverlay(
			{
				visible: true,
				entries: [
					{ id: "a", name: "Read", output: "ok", status: "complete" },
					{ id: "b", name: "Bash", output: "boom", status: "error" },
				],
			},
			60,
			theme,
			10,
		);
		const text = stripAnsi(lines.join("\n"));
		expect(text).toContain("✓ Read");
		expect(text).toContain("✗ Bash");
		// A single failed tool must NOT flood the whole batch band red: the mixed
		// batch keeps the calm success surface, the ✗ mark carries the failure.
		expect(lines.every((line) => line.includes("\x1b[48;2;62;78;68m"))).toBe(true);
		expect(lines.some((line) => line.includes("\x1b[48;2;86;66;66m"))).toBe(false);
		// No blank separator rows: entries sit on one continuous surface.
		expect(lines.some((line) => line.trim() === "")).toBe(false);
		// Each entry's output appears exactly once (no section duplication).
		expect(text.split("ok").length - 1).toBe(1);
		expect(text.split("boom").length - 1).toBe(1);
	});

	test("sequential batch groups entries in start order", () => {
		const lines = renderToolOverlay(
			{
				visible: true,
				entries: [
					{ id: "a", name: "Bash", preview: "cargo build", output: "build ok", status: "complete" },
					{ id: "b", name: "Bash", preview: "cargo test", output: "tests pass", status: "live" },
				],
			},
			60,
			theme,
			10,
		);
		const text = stripAnsi(lines.join("\n"));
		expect(text.indexOf("cargo build")).toBeLessThan(text.indexOf("cargo test"));
		expect(text).toContain("(done)");
		expect(text).toContain("(running)");
		// Pending band while any entry is still live.
		expect(lines.every((line) => line.includes("\x1b[48;2;68;68;76m"))).toBe(true);
	});

	test("done and failed entries show their status marks", () => {
		const done = renderToolOverlay(
			{ visible: true, entries: [{ id: "a", name: "Read", output: "ok", status: "complete" }] },
			60,
			theme,
			10,
		);
		expect(stripAnsi(done.join("\n"))).toContain("✓");
		expect(stripAnsi(done.join("\n"))).toContain("(done)");
		const failed = renderToolOverlay(
			{ visible: true, entries: [{ id: "b", name: "Bash", output: "boom", status: "error" }] },
			60,
			theme,
			10,
		);
		expect(stripAnsi(failed.join("\n"))).toContain("✗");
		expect(stripAnsi(failed.join("\n"))).toContain("(failed)");
		// A wholly-failed batch (every entry errored) still gets the red band.
		expect(failed.every((line) => line.includes("\x1b[48;2;86;66;66m"))).toBe(true);
	});

	test("a live entry keeps the pending band even when a sibling already failed", () => {
		const lines = renderToolOverlay(
			{
				visible: true,
				entries: [
					{ id: "a", name: "Bash", output: "boom", status: "error" },
					{ id: "b", name: "Read", output: "", status: "live" },
				],
			},
			60,
			theme,
			10,
		);
		// Pending (not red) while anything is still running.
		expect(lines.every((line) => line.includes("\x1b[48;2;68;68;76m"))).toBe(true);
		expect(lines.some((line) => line.includes("\x1b[48;2;86;66;66m"))).toBe(false);
	});

	test("output is no longer line-capped; only maxHeight clips the panel", () => {
		const many = Array.from({ length: 20 }, (_, i) => `line-${i}`);
		const lines = renderToolOverlay(
			{
				visible: true,
				entries: [{ id: "t", name: "Bash", output: many.join("\n"), status: "live" }],
			},
			80,
			theme,
			50,
		);
		const text = stripAnsi(lines.join("\n"));
		// All 20 lines survive (no per-entry line cap); maxHeight=50 is ample.
		expect(text).toContain("line-0");
		expect(text).toContain("line-19");
	});

	test("maxHeight clips the panel body", () => {
		const lines = renderToolOverlay(
			{
				visible: true,
				entries: [
					{ id: "a", name: "Bash", preview: "p1", output: "o1\no2\no3", status: "live" },
					{ id: "b", name: "Read", preview: "p2", output: "r1", status: "live" },
				],
			},
			60,
			theme,
			3,
		);
		// Header + 3 output lines = 4 body lines; clipped to 3 → top header drops.
		const text = stripAnsi(lines.join("\n"));
		expect(text).not.toContain("p1");
		expect(text).toContain("Read");
	});
});

test("busy reasoning renders a Working status without a Thinking transcript row", () => {
	const theme = getTheme("graphite");
	const lines = renderView(
		{
			rows: [row({ kind: "thinking", content: "reasoning", status: "live", collapsed: true })],
			hiddenRows: 0,
			input: "",
			cursor: 0,
			busy: true,
			busyElapsedMs: 2500,
			modelName: "m",
			cwd: "/tmp",
		},
		{ width: 40, height: 14, theme },
	);
	const text = stripAnsi(lines.join("\n"));
	expect(text).toContain("Working · 2.5s");
	expect(text).not.toContain("Thinking");
});

describe("live shell command rail (cd location cue)", () => {
	const railTheme = getTheme("graphite");
	const overlay = (preview: string) =>
		({ entries: [{ name: "Bash", status: "live", preview, id: "1" }] }) as never;

	test("leading cd shows a full-command band with the target dir", () => {
		const out = renderShellCommandRail(overlay("cd /a/b/c"), 100, railTheme);
		const text = stripAnsi(out.join(""));
		expect(text).toContain("$");
		expect(text).toContain("/a/b/c");
		expect(text).toContain("cd /a/b/c");
	});

	test("cd anywhere in the command (cd x && ...) still shows the band", () => {
		const out = renderShellCommandRail(
			overlay("cd /repo && ls scripts | grep zeus"),
			100,
			railTheme,
		);
		const text = stripAnsi(out.join(""));
		expect(text).toContain("/repo");
		expect(text).toContain("cd /repo && ls scripts | grep zeus");
	});

	test("a long absolute cd command stays compact and home-shortened", () => {
		const home = process.env.HOME ?? "";
		const out = renderShellCommandRail(
			overlay(`cd ${home}/Projects/very-long-repo-name && bun test src/tui2/view.test.ts src/tui2/command-band-wiring.test.ts src/tui2/e2e-visual.test.ts`),
			80,
			railTheme,
		);
		expect(out.length).toBeLessThanOrEqual(3);
		const text = stripAnsi(out.join("\n"));
		expect(text).toContain("~/Projects/very-long-repo-name");
		expect(text).not.toContain(home);
		expect(text).toMatch(/\+\d+ lines?/);
	});

	test("no cd -> no rail", () => {
		expect(renderShellCommandRail(overlay("ls -la"), 100, railTheme)).toEqual([]);
	});
})
