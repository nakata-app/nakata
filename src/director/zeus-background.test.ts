import { describe, expect, test } from "bun:test";
import { buildRegistry } from "../cli/registry-setup.ts";
import { dispatchZeusInBackground, joinZeusBackground } from "./zeus.ts";
import { clearSessionsForTest, getSession } from "./swarm-session.ts";
import { zeusJoinTool, zeusStatusTool } from "../tools/zeus-session-tools.ts";
import { zeusTool } from "../tools/zeus.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { ToolContext } from "../tools/types.ts";

function mockTextProvider(text: string): LLMProvider {
	return {
		type: "openai",
		model: "test",
		async *complete() {
			yield { type: "text", content: text };
			yield { type: "done", stopReason: "stop" };
		},
		async completeSync() {
			return "";
		},
		async healthCheck() {
			return true;
		},
		async listModels() {
			return ["test"];
		},
	} as unknown as LLMProvider;
}

function deps(provider: LLMProvider) {
	return {
		provider,
		model: "test",
		maxTokens: 100,
		baseRegistry: buildRegistry(),
		baseCtx: { cwd: "/tmp", env: {}, readFileState: new Map() } as ToolContext,
	};
}

const WORKER_TEXT = "SUMMARY: found it\nCONFIDENCE: 80\nCLAIM: x\nEVIDENCE: src/a.ts:1";

function gatedTextProvider(text: string): { provider: LLMProvider; release: () => void } {
	let release!: () => void;
	const gate = new Promise<void>((r) => {
		release = r;
	});
	const provider = {
		type: "openai",
		model: "test",
		async *complete() {
			await gate;
			yield { type: "text", content: text };
			yield { type: "done", stopReason: "stop" };
		},
		async completeSync() {
			return "";
		},
		async healthCheck() {
			return true;
		},
		async listModels() {
			return ["test"];
		},
	} as unknown as LLMProvider;
	return { provider, release };
}

describe("zeus background dispatch (dispatch early, join late)", () => {
	test("dispatch returns a session handle without waiting; join returns the report", async () => {
		clearSessionsForTest();
		const { provider, release } = gatedTextProvider(WORKER_TEXT);
		const { sessionId, total } = dispatchZeusInBackground(
			deps(provider),
			[{ type: "reader", task: "read src/a.ts" }],
		);
		expect(total).toBe(1);
		expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);
		// Inspectable while running.
		expect(getSession(sessionId)?.status).toBe("running");
		release();
		const joined = await joinZeusBackground(sessionId);
		expect(joined.isError).toBeFalsy();
		expect(joined.content).toContain("found it");
		const finalStatus = getSession(sessionId)?.status;
		expect(finalStatus === "completed" || finalStatus === "failed").toBe(true);
	});

	test("multi-worker Zeus defaults to background so the parent stays responsive", async () => {
		clearSessionsForTest();
		const { provider, release } = gatedTextProvider(WORKER_TEXT);
		const d = deps(provider);
		const ctx = {
			cwd: "/tmp", env: {}, readFileState: new Map(),
			dispatchZeusBackground: (tasks: { type: string; task: string }[]) => dispatchZeusInBackground(d, tasks),
		} as unknown as ToolContext;
		const started = await zeusTool.execute({ tasks: [
			{ type: "reader", task: "read src/a.ts" },
			{ type: "scout", task: "inspect src/b.ts" },
		] }, ctx);
		expect(started.isError).toBeFalsy();
		expect(started.content).toContain("background session");
		const id = /session ([0-9a-f-]{36})/.exec(started.content)?.[1];
		expect(id).toBeDefined();
		expect(getSession(id!)?.status).toBe("running");
		release();
		await joinZeusBackground(id!);
	});

	test("Zeus tool background=true returns a handle; ZeusStatus/ZeusJoin work on it", async () => {
		clearSessionsForTest();
		const d = deps(mockTextProvider(WORKER_TEXT));
		const ctx = {
			cwd: "/tmp",
			env: {},
			readFileState: new Map(),
			dispatchZeusBackground: (tasks: { type: string; task: string }[]) =>
				dispatchZeusInBackground(d, tasks),
		} as unknown as ToolContext;
		const started = await zeusTool.execute(
			{ background: true, tasks: [{ type: "reader", task: "read src/a.ts" }] },
			ctx,
		);
		expect(started.isError).toBeFalsy();
		const m = /session ([0-9a-f-]{36})/.exec(started.content);
		expect(m?.[1]).toBeDefined();
		const listed = await zeusStatusTool.execute(
			{},
			{ cwd: "/tmp", env: {}, readFileState: new Map() } as ToolContext,
		);
		expect(listed.content).toContain(m![1]);
		const joined = await zeusJoinTool.execute(
			{ sessionId: m![1] },
			{ cwd: "/tmp", env: {}, readFileState: new Map() } as ToolContext,
		);
		expect(joined.isError).toBeFalsy();
		expect(joined.content).toContain("found it");
	});
});
