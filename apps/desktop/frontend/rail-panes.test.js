import { describe, expect, test } from "bun:test";
import {
	gitStatusLabel,
	normalizeWebUrl,
	tlSnippet,
	visibleTimelineEntries,
} from "./rail-panes.js";

describe("rail-panes helpers", () => {
	test("gitStatusLabel translates git porcelain codes and preserves unknown codes", () => {
		expect(gitStatusLabel("M")).toBe("modified");
		expect(gitStatusLabel("?")).toBe("untracked");
		expect(gitStatusLabel("D")).toBe("deleted");
		expect(gitStatusLabel("Z")).toBe("Z");
	});

	test("tlSnippet extracts first non-empty line and truncates with ellipsis", () => {
		expect(tlSnippet("\n\n  First line here\nSecond line")).toBe("First line here");
		expect(tlSnippet("a".repeat(80), 10)).toBe("aaaaaaaaaa…");
		expect(tlSnippet("")).toBe("");
	});

	test("normalizeWebUrl handles protocol, bare domain, and search terms", () => {
		expect(normalizeWebUrl("")).toBe("");
		expect(normalizeWebUrl("https://example.com")).toBe("https://example.com");
		expect(normalizeWebUrl("example.com/docs")).toBe("https://example.com/docs");
		expect(normalizeWebUrl("hello world")).toBe("https://www.google.com/search?q=hello%20world");
	});

	test("visibleTimelineEntries caps list to recent window", () => {
		const entries = Array.from({ length: 250 }, (_, i) => ({ id: i }));
		const capped = visibleTimelineEntries(entries, 200);
		expect(capped.trimmed).toBe(50);
		expect(capped.visible).toHaveLength(200);
		expect(capped.visible[0].id).toBe(50);
		expect(visibleTimelineEntries(entries.slice(0, 10), 200)).toEqual({
			visible: entries.slice(0, 10),
			trimmed: 0,
		});
	});
});
