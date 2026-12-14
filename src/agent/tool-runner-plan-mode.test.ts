import { afterEach, describe, expect, test } from "bun:test";
import { buildGatedToolRunner } from "./tool-runner.ts";
import { clearModeOverride, getModeOverride, setModeOverride } from "../permission/mode.ts";
import type { ToolCall } from "../types/core.ts";

afterEach(() => clearModeOverride());

const call = (name: string): ToolCall => ({ id: "t1", name, input: {} });

describe("tool runner plan-mode lifecycle", () => {
	test("keeps plan mode active for read-only exploration", async () => {
		setModeOverride("plan");
		const runner = buildGatedToolRunner(
			async () => ({ content: "ok" }),
			{
				config: { mode: "bypassPermissions" },
				ctx: { cwd: process.cwd() },
				toolIsReadOnly: () => true,
			},
			undefined,
		);

		const result = await runner.gate(call("Read"));
		expect(result.approved).toBe(true);
		expect(getModeOverride()).toBe("plan");
	});

	test("first mutating action exits plan mode before permission evaluation", async () => {
		setModeOverride("plan");
		const runner = buildGatedToolRunner(
			async () => ({ content: "ok" }),
			{
				config: { mode: "bypassPermissions" },
				ctx: { cwd: process.cwd() },
				toolIsReadOnly: (name) => name === "Read",
			},
			undefined,
		);

		const result = await runner.gate(call("Write"));
		expect(result.approved).toBe(true);
		expect(getModeOverride()).toBeNull();
	});
});
