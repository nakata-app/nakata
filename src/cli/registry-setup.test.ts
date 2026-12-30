import { describe, expect, test } from "bun:test";
import * as registrySetup from "./registry-setup.ts";

describe("lean mode selection", () => {
	test("--lean and SVELKA_LEAN enable lean mode", () => {
		const isLeanRequested = (
			registrySetup as typeof registrySetup & {
				isLeanRequested?: (
					args: string[],
					env: NodeJS.ProcessEnv,
				) => boolean;
			}
		).isLeanRequested;

		expect(typeof isLeanRequested).toBe("function");
		if (!isLeanRequested) return;
		expect(isLeanRequested(["--lean"], {})).toBe(true);
		expect(isLeanRequested([], { SVELKA_LEAN: "1" })).toBe(true);
		expect(isLeanRequested([], { SVELKA_LEAN: "true" })).toBe(true);
		expect(isLeanRequested([], {})).toBe(false);
	});

	test("lean startup notice explains the active mode and how to leave it", () => {
		const leanStartupNotice = (
			registrySetup as typeof registrySetup & {
				leanStartupNotice?: (toolCount: number) => string;
			}
		).leanStartupNotice;

		expect(typeof leanStartupNotice).toBe("function");
		if (!leanStartupNotice) return;
		const notice = leanStartupNotice(16);
		expect(notice).toContain("lean mode");
		expect(notice).toContain("16 core tools");
		expect(notice).toContain("without --lean");
	});
});

describe("model tool registry", () => {
	test("exposes Weather in full and lean registries", () => {
		const full = registrySetup.buildRegistry();
		const lean = registrySetup.buildCoreRegistry();
		expect(full.get("Weather")?.name).toBe("Weather");
		expect(lean.get("Weather")?.name).toBe("Weather");
	});

	test("exposes scripted Workflow execution", () => {
		const registry = registrySetup.buildRegistry();
		expect(registry.get("Workflow")?.name).toBe("Workflow");
		expect(registry.toDefinitions().map((tool) => tool.name)).toContain("Workflow");
	});

	test("keeps ComputerUse visible in lean mode for development workers", () => {
		const full = registrySetup.buildRegistry();
		const lean = registrySetup.buildCoreRegistry();
		expect(full.get("ComputerUse")?.name).toBe("ComputerUse");
		expect(lean.get("ComputerUse")?.name).toBe("ComputerUse");
		expect(lean.toDefinitions().map((tool) => tool.name)).toContain("ComputerUse");
	});

	// Regression: automatic goal-setting is disabled. SetGoal must NOT be
	// registered, so the model cannot auto-create a persistent project goal that
	// activeGoal() would then re-inject into every session (the "GOAL not yet
	// satisfied" cross-session lock). If someone re-registers it, this fails.
	test("SetGoal is NOT registered (automatic goals disabled)", () => {
		const registry = registrySetup.buildRegistry();
		expect(registry.get("SetGoal")).toBeUndefined();
		expect(registry.toDefinitions().map((tool) => tool.name)).not.toContain(
			"SetGoal",
		);
	});

	test("RedTeam tools are excluded from the OSS registry", () => {
		const full = registrySetup.buildRegistry();
		const lean = registrySetup.buildCoreRegistry();
		for (const name of ["RedTeamStart", "RedTeamWebAudit", "RedTeamWebExploitProof"]) {
			expect(full.get(name)).toBeUndefined();
			expect(lean.get(name)).toBeUndefined();
		}
	});

	test("Computer Use tools are discoverable in the full registry but not eager in Lean mode", () => {
		const full = registrySetup.buildRegistry();
		const lean = registrySetup.buildCoreRegistry();
		for (const name of [
			"ComputerStatus", "ComputerListApps", "ComputerListWindows", "ComputerListSurfaces",
			"ComputerSnapshot", "ComputerFind", "ComputerGet", "ComputerIs", "ComputerWait",
			"ComputerLaunchApp", "ComputerWindow", "ComputerAct", "ComputerHover", "ComputerDrag", "ComputerPointer", "ComputerScreenshot", "ComputerCursorOverlay",
			"ComputerListDisplays", "ComputerCloseApp", "ComputerFocusWindow", "ComputerManageWindow",
			"ComputerOpenSystemSurface", "ComputerPermissionStatus", "ComputerPermissionGuide", "ComputerPermissionRequest",
			"ComputerClipboardRead", "ComputerClipboardWrite", "ComputerClipboardClear",
			"ComputerListNotifications", "ComputerDismissNotification", "ComputerDismissAllNotifications", "ComputerNotificationAction",
			"ComputerSkills", "ComputerVersion", "ComputerHelp", "ComputerSessionStart", "ComputerSessionEnd", "ComputerSessionList", "ComputerSessionGc",
			"ComputerTraceShow", "ComputerTraceExport", "ComputerBatch", "ComputerTripleClick", "ComputerRawPointer",
			"ComputerSandboxStatus", "ComputerSandbox",
		]) {
			expect(full.get(name)?.name).toBe(name);
			expect(full.toDefinitions().map((tool) => tool.name)).toContain(name);
			expect(lean.get(name)).toBeUndefined();
		}
		expect(full.get("ComputerAct")?.readOnly).toBe(false);
		expect(full.get("ComputerLaunchApp")?.readOnly).toBe(false);
		expect(full.get("ComputerWindow")?.readOnly).toBe(false);
		expect(full.get("ComputerHover")?.readOnly).toBe(false);
		expect(full.get("ComputerDrag")?.readOnly).toBe(false);
		expect(full.get("ComputerPointer")?.readOnly).toBe(false);
		expect(full.get("ComputerCursorOverlay")?.readOnly).toBe(false);
		expect(full.get("ComputerScreenshot")?.readOnly).toBe(true);
		expect(full.get("ComputerStatus")?.readOnly).toBe(true);
	});

	test("interactiveCoreToolNames keeps orchestration/coding tools eager and Computer* sub-tools deferred", () => {
		const eager = new Set(registrySetup.interactiveCoreToolNames());
		for (const expected of [
			"Read", "Edit", "Bash", "SwarmStart", "SwarmStatus", "WireSend",
			"Zeus", "Fleet", "EnterPlanMode", "AskUserQuestion", "LSP", "Memory", "ComputerUse",
		]) {
			expect(eager.has(expected)).toBe(true);
		}
		expect(eager.has("ComputerScreenshot")).toBe(false);
		expect(eager.has("ComputerAct")).toBe(false);
	});

	test("buildLazyFullRegistry registers full surface while keeping only minimal eager tools visible", () => {
		const full = registrySetup.buildRegistry();
		const lazy = registrySetup.buildLazyFullRegistry();
		expect(lazy.all().length).toBe(full.all().length);
		expect(lazy.toVisibleDefinitions().map((t) => t.name).sort()).toEqual(
			[...registrySetup.minimalEagerToolNames()].sort(),
		);
		expect(lazy.get("Workflow")?.name).toBe("Workflow");
	});

	test("NAKATA_BOT_NAME dynamically includes BotSend in both core and full registries", () => {
		const prev = process.env.NAKATA_BOT_NAME;
		try {
			delete process.env.NAKATA_BOT_NAME;
			expect(registrySetup.buildCoreRegistry().get("BotSend")).toBeUndefined();
			expect(registrySetup.buildRegistry().get("BotSend")).toBeUndefined();

			process.env.NAKATA_BOT_NAME = "test-bot";
			expect(registrySetup.buildCoreRegistry().get("BotSend")?.name).toBe("BotSend");
			expect(registrySetup.buildRegistry().get("BotSend")?.name).toBe("BotSend");
		} finally {
			if (prev === undefined) delete process.env.NAKATA_BOT_NAME;
			else process.env.NAKATA_BOT_NAME = prev;
		}
	});
});
