import { expect, test } from "bun:test";
import { inlineMarkdown, renderMarkdown } from "./markdown.ts";
import { getTheme } from "./shared/theme.ts";

test("amethyst distinguishes heading levels and underlines links", () => {
	const theme = getTheme("amethyst")!;
	const lines = renderMarkdown("# First\n\n## Second\n\n### Third\n\n#### Fourth", theme).join("\n");
	expect(lines).toContain("\x1b[1;4m"); expect(lines).toContain("\x1b[1;3m"); expect(lines).toContain("\x1b[3m");
	expect(inlineMarkdown("[source](https://example.com)", theme)).toContain("\x1b[4m");
});
test("amethyst fenced diffs distinguish additions, removals and file headers", () => {
	const text = "```diff\n--- a/file\n+++ b/file\n-old\n+new\n unchanged\n```";
	const lines = renderMarkdown(text, getTheme("amethyst")!);
	expect(lines.find(l => l.includes("-old"))).toContain("\x1b[48;2;74;34;29m");
	expect(lines.find(l => l.includes("+new"))).toContain("\x1b[48;2;33;58;43m");
	expect(lines.find(l => l.includes("+++ b/file"))).not.toContain("\x1b[48;");
	expect(renderMarkdown(text, getTheme("graphite")!).join("\n")).not.toContain("\x1b[48;2;74;34;29m");
});
