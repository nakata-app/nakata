import { describe, expect, test } from "bun:test";
import { buildCommandRegistry } from "../commands/index.ts";
import type { ToolContext } from "../tools/types.ts";
import {
	buildHeadlessToolSurface,
	wireHeadlessContextTools,
	wireHeadlessSandboxAndPermissions,
} from "./headless-runtime-setup.ts";

function makeCtx(): ToolContext {
	return {
		cwd: process.cwd(),
		env: {},
		readFileState: new Map(),
	};
}

describe("headless-runtime-setup", () => {

	test("buildHeadlessToolSurface applies lean mode and strips denied tools from visible surface", () => {
		const stderr: string[] = [];
		const ctx = makeCtx();
		const surface = buildHeadlessToolSurface({
			lean: true,
			developmentChild: false,
			permFlags: {
				allow: [],
				deny: ["Bash"],
				mode: undefined,
			},
			ctx,
			writeStderr: (chunk) => stderr.push(chunk),
		});

		expect(surface.tiered).toBe(true);
		expect(stderr.join("")).toContain("[lean]");
		expect(surface.unusableTools.has("Bash")).toBe(true);
		const visibleNames = surface.registry.toVisibleDefinitions().map((d) => d.name);
		expect(visibleNames).not.toContain("Bash");
		expect(visibleNames).not.toContain("Weather");
		expect(visibleNames).not.toContain("ComputerUse");
		expect(visibleNames).toContain("ToolSearch");
		expect(surface.registry.get("Weather")?.name).toBe("Weather");

		const devSurface = buildHeadlessToolSurface({
			lean: true,
			developmentChild: true,
			permFlags: { allow: [], deny: [], mode: undefined },
			ctx: makeCtx(),
			writeStderr: () => {},
		});
		expect(devSurface.registry.toVisibleDefinitions().map((d) => d.name).sort()).toEqual([
			"Glob",
			"Grep",
			"LS",
			"Read",
		]);
	});

	test("buildHeadlessToolSurface honors explicit toolProfile ('scout' restricts visible tools to 5 while keeping full registry; 'full' unrestricts)", () => {
		const scoutStderr: string[] = [];
		const scoutSurface = buildHeadlessToolSurface({
			lean: false,
			developmentChild: false,
			permFlags: { allow: [], deny: [], mode: undefined },
			ctx: makeCtx(),
			toolProfile: "scout",
			writeStderr: (chunk) => scoutStderr.push(chunk),
		});
		expect(scoutSurface.tiered).toBe(true);
		expect(scoutStderr.join("")).toContain("profile=scout");
		expect(scoutSurface.registry.toVisibleDefinitions().map((d) => d.name).sort()).toEqual([
			"Glob",
			"Grep",
			"LS",
			"Read",
			"ToolSearch",
		]);
		// Execution registry stays complete for permissions/ToolSearch expansion
		expect(scoutSurface.registry.get("Bash")).toBeDefined();

		const fullSurface = buildHeadlessToolSurface({
			lean: false,
			developmentChild: false,
			permFlags: { allow: [], deny: [], mode: undefined },
			ctx: makeCtx(),
			toolProfile: "full",
			writeStderr: () => {},
		});
		expect(fullSurface.tiered).toBe(false);
		expect(fullSurface.registry.toVisibleDefinitions().length).toBe(
			fullSurface.registry.toDefinitions().length,
		);
	});

	test("wireHeadlessContextTools wires SlashCommand and Skill loading with truthful errors", async () => {
		const ctx = makeCtx();
		const commandRegistry = buildCommandRegistry();
		wireHeadlessContextTools({
			ctx,
			commandRegistry,
			skillRegistry: {
				all: () => [{ name: "alpha", description: "a", source: "builtin", path: "" } as never],
				load: (name) =>
					name === "alpha"
						? ({ meta: { name: "alpha" }, body: "Do alpha work." } as never)
						: undefined,
			},
			buildCommandContext: () => ({
				cwd: ctx.cwd,
				sessionId: "sess-1",
				sessionPath: "/tmp/s.jsonl",
				model: "claude-sonnet-4-5",
				settings: {},
				permissions: { mode: "default" },
				toolNames: [],
				commands: commandRegistry.infos(),
			}),
		});

		const helpRes = await ctx.runSlashCommand!("help", ["help"]);
		expect(helpRes.isError).toBeFalsy();
		expect(helpRes.content).toContain("/help");

		const unknownRes = await ctx.runSlashCommand!("definitely-not-a-cmd", []);
		expect(unknownRes.isError).toBe(true);
		expect(unknownRes.content).toContain("Unknown command");

		const okSkill = await ctx.loadSkill!("alpha", "--fast");
		expect(okSkill.isError).toBeUndefined();
		expect(okSkill.content).toContain("# Skill: alpha");
		expect(okSkill.content).toContain("Do alpha work.");
		expect(okSkill.content).toContain("Arguments: --fast");

		const badSkill = await ctx.loadSkill!("missing");
		expect(badSkill.isError).toBe(true);
		expect(badSkill.content).toContain("Available skills: alpha");
	});

	test("wireHeadlessSandboxAndPermissions populates ctx.permissionRules and ctx.permissionMode", () => {
		const ctx = makeCtx();
		const permConfig = wireHeadlessSandboxAndPermissions({
			ctx,
			settings: {},
			permFlags: { allow: ["Read"], deny: ["Bash"], mode: "default" },
			botPolicy: null,
			writeStderr: () => {},
		});
		expect(permConfig.mode).toBe("default");
		expect(ctx.permissionMode).toBe("default");
		expect(ctx.permissionRules?.allow).toContain("Read");
		expect(ctx.permissionRules?.deny).toContain("Bash");
	});
});
