import { expect, test } from "bun:test";
import { defaultMcpLazyForInteractiveTui } from "./config.ts";

test("interactive TUI defaults MCP servers to deferred", () => {
	expect(defaultMcpLazyForInteractiveTui({
		env: {},
		argv: ["bun", "svelka"],
		stdinIsTTY: true,
		stdoutIsTTY: true,
	})).toBe(true);
});

test("headless and explicit MCP policy keep ownership of eager/lazy behavior", () => {
	expect(defaultMcpLazyForInteractiveTui({
		env: {},
		argv: ["bun", "svelka", "-p", "hello"],
		stdinIsTTY: true,
		stdoutIsTTY: true,
	})).toBe(false);
	expect(defaultMcpLazyForInteractiveTui({
		env: { SVELKA_MCP_LAZY: "0" },
		argv: ["bun", "svelka"],
		stdinIsTTY: true,
		stdoutIsTTY: true,
	})).toBe(false);
	expect(defaultMcpLazyForInteractiveTui({
		env: {},
		argv: ["bun", "svelka"],
		stdinIsTTY: false,
		stdoutIsTTY: true,
	})).toBe(false);
});
