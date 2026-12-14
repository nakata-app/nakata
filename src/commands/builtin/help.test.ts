import { describe, expect, test } from "bun:test";
import type { CommandContext } from "../types.ts";
import { helpCommand } from "./help.ts";

describe("/help lean mode visibility", () => {
	test("shows how to enter and leave lean mode", async () => {
		const ctx: CommandContext = {
			cwd: "/tmp",
			sessionId: "test",
			sessionPath: "/tmp/test.jsonl",
			model: "test-model",
			settings: {},
			toolNames: [],
			commands: [
				{
					name: helpCommand.name,
					description: helpCommand.description,
					type: helpCommand.type,
				},
			],
		};

		const result = await helpCommand.execute({ args: [], raw: "/help" }, ctx);

		expect(result.content).toContain("nakata --lean");
		expect(result.content).toContain("without --lean");
	});
});
