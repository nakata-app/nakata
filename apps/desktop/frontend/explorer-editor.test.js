import { describe, expect, test } from "bun:test";
import { formatProjectTag, previewKindForPath } from "./explorer-editor.js";

describe("explorer-editor helpers", () => {
	test("previewKindForPath selects renderer by extension and interface mode", () => {
		expect(previewKindForPath("README.md", { isSignature: true })).toBe("markdown");
		expect(previewKindForPath("README.md", { isSignature: false })).toBe("source");
		expect(previewKindForPath("diagram.SVG")).toBe("svg");
		expect(previewKindForPath("page.html")).toBe("html");
		expect(previewKindForPath("page.htm")).toBe("html");
		expect(previewKindForPath("app.js")).toBe("source");
		expect(previewKindForPath("page.html", { renderDocument: false })).toBe("source");
	});

	test("formatProjectTag extracts workspace basename cleanly", () => {
		expect(formatProjectTag("")).toBe("");
		expect(formatProjectTag("~")).toBe("");
		expect(formatProjectTag("/Users/macmini/Projects/nakata-cli-rsi/")).toBe("nakata-cli-rsi");
		expect(formatProjectTag("/tmp/demo")).toBe("demo");
	});
});
