import { describe, expect, test } from "bun:test";
import { buildCommandRegistry } from "../commands/index.ts";
import { shouldDeferMcpForLocalCommand } from "./local-command-mcp.ts";

describe("shouldDeferMcpForLocalCommand", () => {
	const registry = buildCommandRegistry();

	test("defers eager MCP for single-shot non-MCP-surface local commands", () => {
		expect(shouldDeferMcpForLocalCommand("/mcp list --json", false, registry)).toBe(true);
		expect(shouldDeferMcpForLocalCommand("/cost", false, registry)).toBe(true);
		expect(shouldDeferMcpForLocalCommand("/usage", false, registry)).toBe(true);
		expect(shouldDeferMcpForLocalCommand("/models", false, registry)).toBe(true);
		expect(shouldDeferMcpForLocalCommand("/permissions", false, registry)).toBe(true);
		expect(shouldDeferMcpForLocalCommand("/login status", false, registry)).toBe(true);
	});

	test("preserves eager MCP for local commands that report live MCP tools or prompts", () => {
		expect(shouldDeferMcpForLocalCommand("/status", false, registry)).toBe(false);
		expect(shouldDeferMcpForLocalCommand("/help", false, registry)).toBe(false);
		expect(shouldDeferMcpForLocalCommand("/doctor", false, registry)).toBe(false);
		expect(shouldDeferMcpForLocalCommand("/context", false, registry)).toBe(false);
	});

	test("never defers MCP for stream-json sessions, prompt commands, unknown commands, or plain prompts", () => {
		expect(shouldDeferMcpForLocalCommand("/cost", true, registry)).toBe(false);
		expect(shouldDeferMcpForLocalCommand("/mcp__mock__greet", false, registry)).toBe(false);
		expect(shouldDeferMcpForLocalCommand("/mcp-check", false, registry)).toBe(false);
		expect(shouldDeferMcpForLocalCommand("fix the bug in src/foo.ts", false, registry)).toBe(false);
	});
});
