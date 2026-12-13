import { describe, expect, test } from "bun:test";
import { HookManager } from "./manager.ts";
import { PluginManager } from "../plugins/plugin.ts";

function makeManager(
	plugins?: PluginManager,
	settings: Record<string, unknown> = {},
): HookManager {
	return new HookManager({
		settings: settings as never,
		cwd: "/tmp",
		env: {},
		sessionId: "sess-1",
		transcriptPath: "/tmp/transcript.jsonl",
		plugins,
	});
}

describe("HookManager plugin bridge", () => {
	test("a plugin block decision folds into the outcome", async () => {
		const plugins = new PluginManager();
		await plugins.register({
			id: "guard",
			name: "Guard",
			version: "1.0.0",
			hooks: [
				{
					event: "PreToolUse",
					handler: async () => ({
						decision: "block",
						reason: "plugin says no",
						hookSpecificOutput: {
							permissionDecision: "deny" as const,
						},
					}),
				},
			],
		});
		const hooks = makeManager(plugins);
		const outcome = await hooks.run("PreToolUse", { tool_name: "Bash" }, "Bash");
		expect(outcome.blocked).toBe(true);
		expect(outcome.reason).toContain("plugin says no");
	});

	test("plugin hook with no decision leaves the outcome open", async () => {
		const plugins = new PluginManager();
		await plugins.register({
			id: "quiet",
			name: "Quiet",
			version: "1.0.0",
			hooks: [
				{
					event: "PreToolUse",
					handler: async () => undefined,
				},
			],
		});
		const hooks = makeManager(plugins);
		const outcome = await hooks.run("PreToolUse", { tool_name: "Bash" }, "Bash");
		expect(outcome.blocked).toBe(false);
		expect(outcome.approved).toBe(false);
		expect(outcome.stop).toBe(false);
	});

	test("plugin toolFilter skips non-matching tools", async () => {
		const plugins = new PluginManager();
		await plugins.register({
			id: "filtered",
			name: "Filtered",
			version: "1.0.0",
			hooks: [
				{
					event: "PreToolUse",
					toolFilter: "Edit",
					handler: async () => ({ decision: "block" }),
				},
			],
		});
		const hooks = makeManager(plugins);
		const other = await hooks.run("PreToolUse", { tool_name: "Bash" }, "Bash");
		expect(other.blocked).toBe(false);
		const edit = await hooks.run("PreToolUse", { tool_name: "Edit" }, "Edit");
		expect(edit.blocked).toBe(true);
	});

	test("plugin stop signal folds into the outcome", async () => {
		const plugins = new PluginManager();
		await plugins.register({
			id: "stopper",
			name: "Stopper",
			version: "1.0.0",
			hooks: [
				{
					event: "Stop",
					handler: async () => ({
						continue: false,
						stopReason: "plugin wants out",
					}),
				},
			],
		});
		const hooks = makeManager(plugins);
		const outcome = await hooks.run("Stop");
		expect(outcome.stop).toBe(true);
		expect(outcome.stopReason).toBe("plugin wants out");
	});

	test("plugin engine errors are contained, not thrown", async () => {
		const plugins = new PluginManager();
		await plugins.register({
			id: "bad",
			name: "Bad",
			version: "1.0.0",
			hooks: [
				{
					event: "PreToolUse",
					handler: async () => {
						throw new Error("boom");
					},
				},
			],
		});
		const hooks = makeManager(plugins);
		const outcome = await hooks.run("PreToolUse", { tool_name: "Bash" }, "Bash");
		expect(outcome.blocked).toBe(false);
		expect(outcome.approved).toBe(false);
		expect(outcome.stop).toBe(false);
	});
});
