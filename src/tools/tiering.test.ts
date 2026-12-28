import { describe, expect, test } from "bun:test";
import { ToolRegistry, makeExecuteTool } from "./registry.ts";
import { toolSearchTool } from "./tool-search.ts";
import type { Tool, ToolContext } from "./types.ts";

function stubTool(name: string, description = `stub ${name}`): Tool {
	return {
		name,
		description,
		inputSchema: { type: "object" },
		readOnly: true,
		async execute(input: Record<string, unknown>) {
			return { content: `${name} ran` };
		},
	};
}

function ctx(): ToolContext {
	return {
		cwd: "/tmp",
		env: { PATH: "/usr/bin" },
		readFileState: new Map(),
	};
}

describe("tiered tool loading", () => {
	test("unrestricted by default: visible == full", () => {
		const reg = new ToolRegistry();
		reg.register(stubTool("Bash"));
		reg.register(stubTool("CronCreate"));
		expect(reg.isVisible("Bash")).toBe(true);
		expect(reg.isVisible("CronCreate")).toBe(true);
		expect(reg.toVisibleDefinitions().map((d) => d.name)).toEqual(
			reg.toDefinitions().map((d) => d.name),
		);
	});

	test("setVisible restricts schemas but keeps execution whole", async () => {
		const reg = new ToolRegistry();
		reg.register(stubTool("Bash"));
		reg.register(stubTool("CronCreate"));
		reg.setVisible(["Bash", "NoSuchTool"]);
		expect(reg.toVisibleDefinitions().map((d) => d.name)).toEqual(["Bash"]);
		// Execution layer still sees everything: no capability loss.
		const run = makeExecuteTool(reg, ctx());
		const res = await run({ id: "1", name: "CronCreate", input: {} });
		expect(res.isError).not.toBe(true);
		expect(res.content).toContain("CronCreate ran");
	});

	test("attachVisible unions; no-op when unrestricted", () => {
		const reg = new ToolRegistry();
		reg.register(stubTool("Bash"));
		reg.register(stubTool("CronCreate"));
		reg.attachVisible(["CronCreate"]);
		expect(reg.toVisibleDefinitions().length).toBe(2);
		reg.setVisible(["Bash"]);
		reg.attachVisible(["CronCreate", "Ghost"]);
		expect(reg.toVisibleDefinitions().map((d) => d.name).sort()).toEqual([
			"Bash",
			"CronCreate",
		]);
		reg.clearVisible();
		expect(reg.toVisibleDefinitions().length).toBe(2);
	});

	test("ToolSearch attaches matches, not empty listings", async () => {
		const reg = new ToolRegistry();
		reg.register(stubTool("Bash"));
		reg.register(stubTool("CronCreate", "schedule a cron job"));
		reg.setVisible(["Bash"]);
		const c = ctx();
		c.toolCatalog = reg.all().map((t) => ({ name: t.name, description: t.description }));
		c.attachVisibleTools = (names: string[]) => reg.attachVisible(names);
		const hit = await toolSearchTool.execute({ query: "cron" }, c);
		expect(hit.isError).not.toBe(true);
		expect(hit.content).toContain("CronCreate");
		expect(hit.content).toContain("Attached");
		expect(reg.isVisible("CronCreate")).toBe(true);
		const reg2 = new ToolRegistry();
		reg2.register(stubTool("Bash"));
		reg2.register(stubTool("CronCreate"));
		reg2.setVisible(["Bash"]);
		const c2 = ctx();
		c2.toolCatalog = reg2.all().map((t) => ({ name: t.name, description: t.description }));
		let attached: string[] | null = null;
		c2.attachVisibleTools = (names: string[]) => {
			attached = names;
		};
		await toolSearchTool.execute({ query: "" }, c2);
		expect(attached).toBeNull();
		expect(reg2.isVisible("CronCreate")).toBe(false);
	});

	test("ToolSearch matches and attaches tools on multi-word queries", async () => {
		const reg = new ToolRegistry();
		reg.register(stubTool("Bash", "run shell commands"));
		reg.register(stubTool("REPL", "Execute JavaScript or TypeScript in an in-process context"));
		reg.setVisible(["Bash"]);
		const c = ctx();
		c.toolCatalog = reg.all().map((t) => ({ name: t.name, description: t.description }));
		c.attachVisibleTools = (names: string[]) => reg.attachVisible(names);
		const hit = await toolSearchTool.execute({ query: "REPL execute inline code" }, c);
		expect(hit.isError).not.toBe(true);
		expect(hit.content).toContain("REPL");
		expect(hit.content).toContain("Attached 1 tool(s)");
		expect(reg.isVisible("REPL")).toBe(true);
	});

	test("ToolSearch does not auto-attach Computer* sub-tools on unrelated queries when core tools match", async () => {
		const reg = new ToolRegistry();
		reg.register(stubTool("Bash", "run shell commands"));
		reg.register(stubTool("Skill", "load a skill by name"));
		reg.register(stubTool("ComputerUse", "unified desktop automation"));
		reg.register(stubTool("ComputerSkills", "list computer skills"));
		reg.register(stubTool("ComputerScreenshot", "capture desktop screenshot"));
		reg.setVisible(["Bash", "Skill", "ComputerUse"]);
		const c = ctx();
		c.toolCatalog = reg.all().map((t) => ({ name: t.name, description: t.description }));
		c.attachVisibleTools = (names: string[]) => reg.attachVisible(names);

		// Searching "skill" matches both Skill and ComputerSkills, but must NOT mutate tools[]
		// by attaching ComputerSkills (which invalidates the provider KV cache prefix).
		const skillHit = await toolSearchTool.execute({ query: "skill" }, c);
		expect(skillHit.isError).not.toBe(true);
		expect(skillHit.content).toContain("Skill");
		expect(reg.isVisible("ComputerSkills")).toBe(false);

		// Explicit desktop/GUI query still attaches ComputerScreenshot normally.
		const guiHit = await toolSearchTool.execute({ query: "screenshot" }, c);
		expect(guiHit.isError).not.toBe(true);
		expect(reg.isVisible("ComputerScreenshot")).toBe(true);
	});
});
