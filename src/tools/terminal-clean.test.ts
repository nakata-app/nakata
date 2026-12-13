import { describe, expect, test } from "bun:test";
import { cleanTerminalOutput } from "./terminal-clean.ts";

describe("cleanTerminalOutput", () => {
	test("returns empty string on empty input", () => {
		expect(cleanTerminalOutput("")).toBe("");
	});

	test("preserves clean plain text intact", () => {
		const input = "Hello world\nThis is a test\n";
		expect(cleanTerminalOutput(input)).toBe(input);
	});

	test("strips ANSI color and control codes", () => {
		const input = "\x1b[32m✔ Success\x1b[0m: compiled \x1b[1m42\x1b[0m modules in \x1b[33m120ms\x1b[0m";
		expect(cleanTerminalOutput(input)).toBe("✔ Success: compiled 42 modules in 120ms");
	});

	test("resolves in-place carriage-return spinner/progress frames", () => {
		const input =
			"[1/3] Downloading deps...\r" +
			"[2/3] Extracting tarballs...\r" +
			"[3/3] Done in 1.4s\n" +
			"Ready to serve.";
		expect(cleanTerminalOutput(input)).toBe(
			"[3/3] Done in 1.4s\nReady to serve.",
		);
	});

	test("collapses excessive blank lines", () => {
		const input = "Header\n\n\n\n\n\nFooter";
		expect(cleanTerminalOutput(input)).toBe("Header\n\nFooter");
	});

	test("combines ANSI stripping, carriage return resolution and newline cleanup", () => {
		const input =
			"\x1b[34m[vite]\x1b[0m building client...\r" +
			"\x1b[34m[vite]\x1b[0m \x1b[32m✓ 152 modules transformed.\x1b[0m\n\n\n\n" +
			"dist/index.js   48.2 kB\n";
		expect(cleanTerminalOutput(input)).toBe(
			"[vite] ✓ 152 modules transformed.\n\ndist/index.js   48.2 kB\n",
		);
	});
});
