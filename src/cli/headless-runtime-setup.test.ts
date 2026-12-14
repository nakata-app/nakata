import { describe, expect, test } from "bun:test";
import { buildCommandRegistry } from "../commands/index.ts";
import type { ToolContext } from "../tools/types.ts";
import {
	buildHeadlessToolSurface,
	filterEnterprisePlugins,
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
	test("filterEnterprisePlugins keeps only nakata-enterprise-security entries", () => {
		expect(filterEnterprisePlugins(undefined)).toEqual([]);
		expect(
			filterEnterprisePlugins([
				"random-plugin",
				"nakata-enterprise-security",
				{ id: "other" },
				{ id: "nakata-enterprise-security", enabled: true },
				{ path: "nakata-enterprise-security" },
				null,
			]),
		).toEqual([
			"nakata-enterprise-security",
			{ id: "nakata-enterprise-security", enabled: true },
			{ path: "nakata-enterprise-security" },
		]);
	});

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

		expect(surface.tiered).toBe(false);
		expect(stderr.join("")).toContain("[lean]");
		expect(surface.unusableTools.has("Bash")).toBe(true);
		const visibleNames = surface.registry.toVisibleDefinitions().map((d) => d.name);
		expect(visibleNames).not.toContain("Bash");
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
