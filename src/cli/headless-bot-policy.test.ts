import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { outwardAskPatterns } from "../bots/scope.ts";
import { checkPermission } from "../permission/engine.ts";
import type { PermissionConfig } from "../permission/types.ts";
import { applyBotPolicy, resolveBotPolicy } from "./headless-options.ts";

const argv = process.argv;
afterEach(() => {
	process.argv = argv;
});

const policy = { bot: "ops", runId: "20261030-030000-abcd", approvalDir: "/tmp/a", approvalTimeoutMs: 1000, askTools: ["Write"], askPatterns: outwardAskPatterns() };

test("--bot-policy is read from its file; without the flag nothing changes", () => {
	const file = join(mkdtempSync(join(tmpdir(), "policy-")), "p.json");
	writeFileSync(file, JSON.stringify(policy));
	process.argv = ["bun", "nakata", "-p", "hi", "--bot-policy", file];
	expect(resolveBotPolicy()).toEqual(policy);
	process.argv = ["bun", "nakata", "-p", "hi"];
	expect(resolveBotPolicy()).toBeNull();
});

test("a bot policy's asks come before every mode and only the owner answers them", () => {
	const config: PermissionConfig = { mode: "default", allow: ["Bash", "Write"], deny: ["Bash(sudo:*)"], autoApprove: { enabled: true } };
	applyBotPolicy(config, policy);
	expect(config.allow).toEqual(["Bash", "Write"]);
	expect(config.deny).toEqual(["Bash(sudo:*)"]);
	expect(config.autoApprove).toBeUndefined(); // settings cannot turn on auto approval for a bot
	expect(config.hooksMayApprove).toBe(false);
	const ctx = { cwd: "/w" };
	expect(checkPermission("Write", { file_path: "/w/a", content: "" }, config, ctx).behavior).toBe("ask");
	expect(checkPermission("Bash", { command: "git push" }, config, ctx).behavior).toBe("ask");
	expect(checkPermission("Bash", { command: "git status" }, config, ctx).behavior).toBe("allow");
	expect(checkPermission("Bash", { command: "sudo rm -rf /" }, config, ctx).behavior).toBe("deny");
	// Even if the run's mode were bypass, the ask list still asks.
	expect(checkPermission("Write", { file_path: "/w/a", content: "" }, { ...config, mode: "bypassPermissions" }, ctx).behavior).toBe("ask");
	// Touching the bot system's own files from the shell asks too.
	expect(checkPermission("Bash", { command: "printf x > ~/.nakata/bots/approvals/r-a1.decision" }, config, ctx).behavior).toBe("ask");
});
