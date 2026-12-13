import { describe, expect, test } from "bun:test";
import { oauthExecArgs, toOAuthEffort } from "./oauth.ts";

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
});
