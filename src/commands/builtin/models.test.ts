import { describe, expect, test } from "bun:test";
import { modelsCommand } from "./models.ts";

describe("/models --json", () => {
	test("returns the local provider snapshot without a network probe", async () => {
		const result = await modelsCommand.execute(
			{ args: ["--json"], raw: "/models --json" },
			{ cwd: "/workspace", sessionId: "session", sessionPath: "", model: "", settings: {}, toolNames: [], commands: [] },
		);
		const providers = JSON.parse(result.content) as Array<Record<string, unknown>>;
		expect(providers.length).toBeGreaterThan(0);
		expect(providers[0]).toEqual(
			expect.objectContaining({
				provider: expect.any(String),
				label: expect.any(String),
				keyEnv: expect.any(String),
				keySet: expect.any(Boolean),
				models: expect.any(Array),
			}),
		);
		const key = process.env.OPENAI_API_KEY;
		if (key) expect(result.content).not.toContain(key);
	});
});
