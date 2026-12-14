import { expect, test } from "bun:test";
import {
	guardableSystemPrompt,
	providerFailureFriendly,
	REDACTION_MARK,
	redactPromptLeak,
} from "./output-guard.ts";

test("providerFailureFriendly maps a 429 status to a readable label", () => {
	const line = providerFailureFriendly({
		provider: "openai",
		model: "deepseek-v4-pro",
		endpoint: "https://ollama.com/v1",
		status: 429,
	});
	expect(line).toBe(
		"rate limited (provider openai · model deepseek-v4-pro · https://ollama.com/v1)",
	);
});

test("providerFailureFriendly falls back to the raw status for unknown codes", () => {
	expect(providerFailureFriendly({ status: 418, provider: "openai", model: "m", endpoint: "e" })).toBe(
		"HTTP 418 (provider openai · model m · e)",
	);
});

test("providerFailureFriendly keeps identity-only content (no message, no payload)", () => {
	const line = providerFailureFriendly({ provider: "openai", model: "m", endpoint: "e", status: 503 });
	expect(line).not.toBeNull();
	expect(line!).not.toContain("redact");
	expect(line!.length).toBeLessThan(120);
});

test("providerFailureFriendly returns null when no structured failure is present", () => {
	expect(providerFailureFriendly(null)).toBeNull();
	expect(providerFailureFriendly(undefined)).toBeNull();
});

test("providerFailureFriendly exposes only safe machine-readable error metadata", () => {
  expect(providerFailureFriendly({ provider: "openrouter", model: "m", endpoint: "e", code: "provider_error", errorType: "upstream" })).toBe(
    "provider error [code provider_error · type upstream] (provider openrouter · model m · e)",
  );
});

test("guardableSystemPrompt excludes Tool inventory so ToolSearch output is not redacted as a prompt leak", () => {
	const systemPrompt = [
		"You are Nakata, a principal software engineer who investigates from evidence and verifies real execution paths.",
		[
			"# Tool inventory",
			"Every tool available this session is listed below.",
			"- REPL: Execute JavaScript or TypeScript in an in-process Bun context and return structured output.",
			"- Bash: Execute a shell command in the workspace and return stdout and stderr.",
		].join("\n"),
		"# Security ground rules\nNever invent or guess URLs when solving tasks for the user in the terminal.",
	].join("\n\n");

	const guarded = guardableSystemPrompt(systemPrompt);
	const toolSearchOutput =
		"2 match(es) for \"repl\":\n" +
		"  - REPL: Execute JavaScript or TypeScript in an in-process Bun context and return structured output.\n" +
		"  - Bash: Execute a shell command in the workspace and return stdout and stderr.";
	const res = redactPromptLeak(toolSearchOutput, guarded);
	expect(res.leaked).toBe(false);
	expect(res.text).not.toContain(REDACTION_MARK);
	expect(res.text).toContain("REPL: Execute JavaScript or TypeScript");
});
