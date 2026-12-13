import { expect, test } from "bun:test";
import { renderMarkdown } from "./markdown.ts";
import { colorToAnsi, getTheme } from "./shared/theme.ts";
import { highlightShellCommand } from "./syntax-highlight.ts";
import { renderActivity, renderTimelineToolRow } from "./view.ts";

const theme = getTheme("aurora");
const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

test("Aurora shell preview distinguishes commands, arguments, strings and operators", () => {
	const command = "cat src/tui2/shared/kitty.ts; sed -n '1,125p' src/tui2/view.ts && git status --short";
	const result = highlightShellCommand(command, theme);
	expect(strip(result)).toBe(command);
	expect(result).toContain(`${colorToAnsi(theme.syntaxFunction!)}cat`);
	expect(result).toContain(`${colorToAnsi(theme.syntaxFunction!)}sed`);
	expect(result).toContain(`${colorToAnsi(theme.syntaxVariable!)}src/tui2/view.ts`);
	expect(result).toContain(`${colorToAnsi(theme.syntaxString!)}'1,125p'`);
	expect(result).toContain(`${colorToAnsi(theme.syntaxPunctuation!)}--short`);
	expect(result).toContain(`${colorToAnsi(theme.syntaxOperator!)}&&`);
});

test("shell coloring preserves incomplete input, escapes, assignments and redirects", () => {
	for (const command of [
		"SVELKA_PEER='full body' git status > /tmp/status",
		"printf '%s\\n' a\\ b # comment\ncat /tmp/status",
		"echo \"unfinished $value",
		"rg 'unfinished",
		"cat < file; git status 2>> errors",
		"echo 'α 🐈'\t&&\ncat ./ü.ts",
	]) expect(strip(highlightShellCommand(command, theme))).toBe(command);
	const result = highlightShellCommand("SVELKA_PEER='full body' git status > /tmp/status", theme);
	expect(result).toContain(`${colorToAnsi(theme.syntaxFunction!)}git`);
	expect(result).toContain(`${colorToAnsi(theme.syntaxVariable!)}/tmp/status`);
});

test("Aurora code fences use blue functions and pale yellow builtins", () => {
	const code = "```python\ndef greet(value: int):\n    return str(value)\n```";
	const result = renderMarkdown(code, theme).join("\n");
	expect(result).toContain(`${colorToAnsi(theme.syntaxFunction!)}greet`);
	expect(result).toContain(`${colorToAnsi(theme.syntaxType!)}int`);
	expect(strip(result)).toContain("def greet(value: int):");
});

test("shell coloring leaves other themes on their existing target tone", () => {
	const other = getTheme("amethyst");
	const result = highlightShellCommand("git status --short", other);
	expect(result).toBe(`${colorToAnsi(other.toolTarget ?? other.question)}git status --short\x1b[39m`);
});

test("live Bash reads and hidden overlays retain syntax colors in the activity line", () => {
	const command = "cat src/tui2/shared/kitty.ts";
	const row = { id: "bash", revision: 0, kind: "tool" as const, name: "Bash", preview: command, content: "", status: "live" as const };
	for (const state of [
		{ rows: [row] },
		{ rows: [], toolOverlay: { visible: false, entries: [{ id: "bash", name: "Bash", preview: command, output: "", status: "live" as const }] } },
	]) {
		const result = renderActivity({ busy: true, busyElapsedMs: 2300, themeName: "aurora", ...state }, 100, theme).join("\n");
		expect(strip(result)).toContain(command);
		expect(strip(result)).toContain("· 2.3s");
		expect(result).toContain(`${colorToAnsi(theme.syntaxFunction!)}cat`);
		expect(result).toContain(`${colorToAnsi(theme.syntaxVariable!)}src/tui2/shared/kitty.ts`);
	}
});

test("completed Bash timeline rows keep the same syntax palette", () => {
	const result = renderTimelineToolRow({
		id: "bash", revision: 0, kind: "tool", name: "Bash", preview: "sed -n '1,125p' src/tui2/view.ts",
		content: "", status: "complete", collapsed: true,
	}, 100, theme).join("\n");
	expect(strip(result)).toContain("sed -n '1,125p' src/tui2/view.ts");
	expect(result).toContain(`${colorToAnsi(theme.syntaxFunction!)}sed`);
	expect(result).toContain(`${colorToAnsi(theme.syntaxString!)}'1,125p'`);
});
