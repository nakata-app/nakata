import { describe, expect, test } from "bun:test";
import {
	OAuthCliMissingError,
	OAuthProvider,
	oauthExecArgs,
	toOAuthEffort,
} from "./oauth.ts";

describe("OAuth reasoning effort", () => {
	test("maps Svelka ultracode to OAuth max without enabling delegation", () => {
		expect(toOAuthEffort("ultracode")).toBe("max");
	});

	test("passes the selected effort as a CLI config override", () => {
		const args = oauthExecArgs("gpt-5.6-sol", "/tmp/reply.txt", "medium");
		const configIndex = args.indexOf("-c");

		expect(configIndex).toBeGreaterThan(-1);
		expect(args[configIndex + 1]).toBe('model_reasoning_effort="medium"');
		expect(args).toContain("--model");
		expect(args).toContain("gpt-5.6-sol");
		expect(args).toContain("/tmp/reply.txt");
	});

	test("fails fast with actionable non-retryable error and no stderr JSON when CLI is missing", async () => {
		const origWrite = process.stderr.write.bind(process.stderr);
		let stderrSeen = "";
		process.stderr.write = ((chunk: string | Uint8Array) => {
			stderrSeen += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
			return true;
		}) as typeof process.stderr.write;
		try {
			const codexProvider = new OAuthProvider("gpt-5.6-sol", undefined, () => null);
			expect(await codexProvider.healthCheck()).toBe(false);
			await expect(
				codexProvider.completeSync({
					model: "gpt-5.6-sol",
					systemPrompt: "",
					messages: [{ type: "user", content: "hi" }],
					tools: [],
					maxTokens: 16,
				}),
			).rejects.toBeInstanceOf(OAuthCliMissingError);

			const events: Array<{ type: string; error?: string; retryable?: boolean; retryExhausted?: boolean }> = [];
			for await (const ev of codexProvider.complete({
				model: "gpt-5.6-sol",
				systemPrompt: "",
				messages: [{ type: "user", content: "hi" }],
				tools: [],
				maxTokens: 16,
			})) {
				events.push(ev as never);
			}
			expect(events).toHaveLength(1);
			expect(events[0]?.type).toBe("error");
			expect(events[0]?.retryable).toBe(false);
			expect(events[0]?.retryExhausted).toBe(true);
			expect(events[0]?.error).toContain('requires the "codex" CLI');
			expect(events[0]?.error).toContain("gpt-5.6-luna");
			expect(stderrSeen).toBe("");

			const claudeProvider = new OAuthProvider("claude-code/claude-haiku-5-5", undefined, (cmd) =>
				cmd === "claude" ? null : "/usr/bin/codex",
			);
			expect(await claudeProvider.healthCheck()).toBe(false);
		} finally {
			process.stderr.write = origWrite;
		}
	});
});
