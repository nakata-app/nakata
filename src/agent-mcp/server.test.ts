import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentMcpServer } from "./server.ts";
import { AgentTaskManager } from "./task-manager.ts";
import { pollUntilSettled, timeoutBudgetMs } from "./task-poll.ts";

const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup(): { root: string; server: AgentMcpServer } {
	const root = mkdtempSync(join(tmpdir(), "svelka-agent-mcp-server-"));
	roots.push(root);
	const fake = join(root, "fake.ts");
	writeFileSync(fake, `#!/usr/bin/env bun
const args=process.argv.slice(2);
const p=args[args.indexOf("-p")+1];
console.log(JSON.stringify({type:"text",content:"ok:"+p}));
console.log(JSON.stringify({type:"result",session_id:"mcp-session",is_error:false}));
`);
	chmodSync(fake, 0o755);
	const manager = new AgentTaskManager({
		allowedRoots: [root],
		runner: { command: process.execPath, prefixArgs: [fake] },
	});
	return { root, server: new AgentMcpServer(manager) };
}

function toolText(response: Awaited<ReturnType<AgentMcpServer["handle"]>>): any {
	const result = response?.result as { content?: Array<{ text?: string }> } | undefined;
	return JSON.parse(result?.content?.[0]?.text ?? "{}");
}

test("agent MCP exposes high-level task tools, not raw shell/file primitives", async () => {
	const { server } = setup();
	const listed = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
	const names = ((listed?.result as { tools?: Array<{ name: string }> }).tools ?? []).map((tool) => tool.name);
	expect(names).toEqual([
		"svelka_start_task",
		"svelka_get_task",
		"svelka_follow_task",
		"svelka_continue_task",
		"svelka_cancel_task",
	]);
	expect(names.some((name) => /bash|read|write|edit/i.test(name))).toBe(false);
	await server.close();
});

test(
	"start_task returns immediately and status/follow expose Svelka-owned execution",
	async () => {
		const { root, server } = setup();
		const startedResponse = await server.handle({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name: "svelka_start_task", arguments: { prompt: "do work", cwd: root } },
		});
		const started = toolText(startedResponse);
		expect(started.status).toBe("running");
		expect(typeof started.id).toBe("string");

		const task: any = await pollUntilSettled(
			async () =>
				toolText(
					await server.handle({
						jsonrpc: "2.0",
						id: 3,
						method: "tools/call",
						params: { name: "svelka_get_task", arguments: { task_id: started.id } },
					}),
				),
			{ budgetMs: timeoutBudgetMs(10_000), intervalMs: 20, label: "svelka_get_task via server.handle" },
		);
		expect(task.status).toBe("succeeded");
		expect(task.sessionId).toBe("mcp-session");
		expect(task.resultText).toBe("ok:do work");

		const followResponse = await server.handle({
			jsonrpc: "2.0",
			id: 4,
			method: "tools/call",
			params: { name: "svelka_follow_task", arguments: { task_id: started.id, after: 0 } },
		});
		const followed = toolText(followResponse);
		expect(followed.events.some((event: { type: string }) => event.type === "text")).toBe(true);
		await server.close();
	},
	timeoutBudgetMs(45_000),
);
