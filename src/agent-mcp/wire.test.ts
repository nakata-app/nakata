import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { McpClient } from "../mcp/client.ts";
import { pollUntilSettled, timeoutBudgetMs } from "./task-poll.ts";

const roots: string[] = [];
const BIN = resolve(dirname(import.meta.dir), "..", "bin", "svelka-agent-mcp.ts");

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function parseToolText(result: { content?: unknown }): any {
	const blocks = Array.isArray(result.content) ? result.content : [];
	return JSON.parse((blocks[0] as { text?: string } | undefined)?.text ?? "{}");
}

test(
	"real MCP wire can start and observe a Svelka-owned task",
	async () => {
	const root = mkdtempSync(join(tmpdir(), "svelka-agent-mcp-wire-"));
	roots.push(root);
	const fake = join(root, "fake-svelka.ts");
	writeFileSync(fake, `#!/usr/bin/env bun
const args = process.argv.slice(2);
const p = args[args.indexOf("-p") + 1];
console.log(JSON.stringify({type:"text",content:"wire:"+p}));
console.log(JSON.stringify({type:"result",session_id:"wire-session",is_error:false}));
`);
	chmodSync(fake, 0o755);

	const client = new McpClient({
		name: "svelka-agent-test",
		command: process.execPath,
		args: [BIN],
		env: {
			SVELKA_AGENT_ROOT: root,
			SVELKA_AGENT_ALLOWED_ROOTS: root,
			SVELKA_AGENT_BIN: fake,
		},
	}, timeoutBudgetMs(15_000));

		try {
			await client.start();
			const tools = await client.listTools();
			expect(tools.map((tool) => tool.name)).toContain("svelka_start_task");

			const startResult = await client.callTool("svelka_start_task", { prompt: "hello", cwd: root });
			const started = parseToolText(startResult);
			expect(started.status).toBe("running");

			const task = await pollUntilSettled(
				() => client.callTool("svelka_get_task", { task_id: started.id }).then(parseToolText),
				{ budgetMs: timeoutBudgetMs(10_000), intervalMs: 20, label: "svelka_get_task via MCP wire" },
			);
			expect(task.status).toBe("succeeded");
			expect(task.sessionId).toBe("wire-session");
			expect(task.resultText).toBe("wire:hello");
		} finally {
			client.close();
		}
	},
	// Subprocess cold start + polling must finish before bun's test timer;
	// the poll deadline inside fires first and reports the task state.
	// Exceeding the default 5s cap is expected under --max-concurrency load.
	timeoutBudgetMs(45_000),
);
