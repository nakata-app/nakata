import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandContext } from "../types.ts";
import type { ToolContext } from "../../tools/types.ts";
import { slashCommandTool } from "../../tools/slash-command.ts";
import { redteamStrategyCommand } from "./redteam-strategy.ts";

function commandContext(cwd: string): CommandContext {
	return {
		cwd,
		sessionId: "test-session",
		sessionPath: join(cwd, "session.jsonl"),
		model: "test-model",
		settings: {},
		toolNames: [],
		commands: [],
	};
}

test("user-only redteam strategy command reports incumbent and pending state", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "redteam-strategy-command-"));
	try {
		const result = await redteamStrategyCommand.execute(
			{ args: ["status"], raw: "/redteam-strategy status" },
			commandContext(cwd),
		);
		expect(result.isError).not.toBe(true);
		expect(result.content).toContain("Red Team strategy learning");
		expect(result.content).toContain("generation 0");
		expect(result.content).toContain("Pending candidate: none");
		expect(result.content).toContain("scope/capability/source mutation disabled");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("model SlashCommand surface cannot invoke redteam strategy approval", async () => {
	let dispatched = 0;
	const ctx = {
		cwd: process.cwd(),
		env: {},
		readFileState: new Map(),
		runSlashCommand: async () => {
			dispatched += 1;
			return { content: "should not run" };
		},
	} as unknown as ToolContext;
	const result = await slashCommandTool.execute(
		{ command: "redteam-strategy", args: ["approve", "strategy-deadbeef"] },
		ctx,
	);
	expect(result.isError).toBe(true);
	expect(result.content).toContain("not available to the model");
	expect(dispatched).toBe(0);
});
