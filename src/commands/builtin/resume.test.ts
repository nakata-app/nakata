import { test, expect, describe } from "bun:test";
import { preview } from "./resume.ts";

describe("resume session preview", () => {
	test("parses .content out of a raw jsonl user-message line (regression)", () => {
		// The resume picker regressed to dumping this whole JSON object as the
		// row label, filling the panel with a wall of `{"type":"user",...}`.
		const line = JSON.stringify({
			type: "user",
			content: "Selam",
			timestamp: "2026-08-15T17:10:40.276Z",
		});
		const out = preview(line);
		expect(out).toBe("Selam");
		expect(out).not.toContain("{");
		expect(out).not.toContain("\"type\"");
		expect(out).not.toContain("timestamp");
	});

	test("treats a bare (sqlite) content string verbatim", () => {
		expect(preview("just some text")).toBe("just some text");
	});

	test("collapses whitespace and truncates long content", () => {
		const long = "a".repeat(200);
		const out = preview(long);
		expect(out.length).toBeLessThanOrEqual(60);
		expect(out.endsWith("…")).toBe(true);
	});

	test("empty / undefined input renders a placeholder, never a crash", () => {
		expect(preview(undefined)).toBe("(empty)");
		expect(preview("")).toBe("(empty)");
		expect(preview("   ")).toBe("(empty)");
	});

	test("JSON object without a string content falls back to the raw line", () => {
		const line = JSON.stringify({ type: "user", content: 42 });
		// Not a string content: keep the line rather than rendering "(unparseable)".
		expect(preview(line)).toContain("content");
	});
});
