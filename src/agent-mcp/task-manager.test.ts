import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentTaskManager } from "./task-manager.ts";
import { pollUntilSettled, timeoutBudgetMs } from "./task-poll.ts";

const roots: string[] = [];

function tempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "svelka-agent-mcp-"));
	roots.push(root);
	return root;
}

function fakeRunner(root: string, slow = false): string {
	const file = join(root, slow ? "fake-slow.ts" : "fake.ts");
	const body = slow
		? `#!/usr/bin/env bun
console.log(JSON.stringify({type:"text",content:"started"}));
await Bun.sleep(30000);
console.log(JSON.stringify({type:"result",session_id:"slow-session",is_error:false}));
`
		: `#!/usr/bin/env bun
const args = process.argv.slice(2);
const promptAt = args.indexOf("-p");
const resumeAt = args.indexOf("--resume");
const prompt = promptAt >= 0 ? args[promptAt + 1] : "";
console.log(JSON.stringify({type:"text",content:"answer:" + prompt}));
console.log(JSON.stringify({type:"tool_call",id:"t1",name:"Read",input:{file_path:"README.md"}}));
console.log(JSON.stringify({type:"tool_result",id:"t1",content:"ok",is_error:false}));
console.error("diagnostic line");
await Bun.sleep(20);
console.log(JSON.stringify({type:"result",session_id:resumeAt >= 0 ? args[resumeAt + 1] : "session-1",is_error:false}));
`;
	writeFileSync(file, body);
	chmodSync(file, 0o755);
	return file;
}

async function waitDone(manager: AgentTaskManager, id: string): Promise<ReturnType<AgentTaskManager["get"]>> {
	return pollUntilSettled(() => manager.get(id), {
		budgetMs: timeoutBudgetMs(10_000),
		intervalMs: 20,
		label: `agent task ${id}`,
	});
}

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("AgentTaskManager", () => {
	test(
		"runs Svelka as a background task and preserves a resumable session",
		async () => {
			const root = tempRoot();
			const manager = new AgentTaskManager({
				allowedRoots: [root],
				runner: { command: process.execPath, prefixArgs: [fakeRunner(root)] },
				maxConcurrent: 2,
			});

			const started = manager.start({ prompt: "inspect repo", cwd: root });
			expect(started.status).toBe("running");

			const done = await waitDone(manager, started.id);
			expect(done.status).toBe("succeeded");
			expect(done.sessionId).toBe("session-1");
			expect(done.resultText).toContain("answer:inspect repo");

			const followed = manager.follow(started.id, 0, 100);
			expect(followed.events.some((event) => event.type === "tool_call")).toBe(true);
			expect(followed.events.some((event) => event.type === "diagnostic")).toBe(true);

			const continued = manager.continueTask(started.id, "continue");
			const continuedDone = await waitDone(manager, continued.id);
			expect(continuedDone.parentTaskId).toBe(started.id);
			expect(continuedDone.sessionId).toBe("session-1");
			await manager.shutdown();
		},
		timeoutBudgetMs(45_000),
	);
	test("confines cwd to configured roots and never exposes bypass permission mode", () => {
		const root = tempRoot();
		const outside = tempRoot();
		const manager = new AgentTaskManager({
			allowedRoots: [root],
			runner: { command: process.execPath, prefixArgs: [fakeRunner(root)] },
		});

		expect(() => manager.start({ prompt: "x", cwd: outside })).toThrow("outside SVELKA_AGENT_ALLOWED_ROOTS");
		expect(() => manager.start({
			prompt: "x",
			cwd: root,
			permissionMode: "bypassPermissions",
		})).toThrow("bypassPermissions is not available through the agent task bridge");
	});

	test(
		"cancellation terminates the task process group",
		async () => {
			const root = tempRoot();
			const manager = new AgentTaskManager({
				allowedRoots: [root],
				runner: { command: process.execPath, prefixArgs: [fakeRunner(root, true)] },
			});
			const started = manager.start({ prompt: "long", cwd: root });
			await Bun.sleep(50);
			const cancelling = manager.cancel(started.id);
			expect(cancelling.status).toBe("cancelling");
			const done = await waitDone(manager, started.id);
			expect(done.status).toBe("cancelled");
		},
		timeoutBudgetMs(45_000),
	);

	test(
		"enforces concurrent task capacity",
		async () => {
			const root = tempRoot();
			const manager = new AgentTaskManager({
				allowedRoots: [root],
				runner: { command: process.execPath, prefixArgs: [fakeRunner(root, true)] },
				maxConcurrent: 1,
			});
			const first = manager.start({ prompt: "one", cwd: root });
			expect(() => manager.start({ prompt: "two", cwd: root })).toThrow("concurrency limit reached");
			manager.cancel(first.id);
			await waitDone(manager, first.id);
		},
		timeoutBudgetMs(45_000),
	);
});
