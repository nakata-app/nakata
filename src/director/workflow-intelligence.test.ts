import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRegistry } from "../cli/registry-setup.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { ToolContext } from "../tools/types.ts";
import { createRuntime, makeDispatchWorkflow } from "./runtime.ts";
import { clearSessionsForTest, listSessions } from "./swarm-session.ts";
import type { ZeusProgressEvent } from "./worker-stream.ts";

const previousConcurrency = process.env.SVELKA_WORKFLOW_CONCURRENCY;
const previousRuntimeHome = process.env.SVELKA_RUNTIME_HOME;
afterEach(() => {
	if (previousConcurrency === undefined) delete process.env.SVELKA_WORKFLOW_CONCURRENCY;
	else process.env.SVELKA_WORKFLOW_CONCURRENCY = previousConcurrency;
	if (previousRuntimeHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
	else process.env.SVELKA_RUNTIME_HOME = previousRuntimeHome;
});

function provider(text: string, onRequest?: (request: unknown) => void): LLMProvider {
	return {
		type: "openai",
		model: "test",
		async *complete(request: unknown) {
			onRequest?.(request);
			yield { type: "text", content: text };
			yield { type: "done", stopReason: "stop", usage: { input: 1, output: 1 } };
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["test"]; },
	} as unknown as LLMProvider;
}

function runtime(text: string, onRequest?: (request: unknown) => void) {
	return createRuntime({
		provider: provider(text, onRequest),
		model: "test",
		maxTokens: 256,
		baseRegistry: buildRegistry(),
		baseCtx: { cwd: process.cwd(), env: {}, readFileState: new Map() } as ToolContext,
	});
}

const PASS = 'done\nSVELKA_EVIDENCE: {"summary":"done","claims":[{"claim":"checked","evidence":["src/x.ts:1"]}],"verification":["read"],"uncertainties":[]}';

test("workflow rejects mutation-capable editor profile", async () => {
	const rt = runtime(PASS);
	await expect(rt.agent("change x", { profile: "editor" })).rejects.toThrow("Workflow agents are read-only");
});

test("workflow verifier fails closed without an explicit pass verdict", async () => {
	const rt = runtime('no\nSVELKA_EVIDENCE: {"summary":"regression","claims":[{"claim":"broken","evidence":["cmd: test failed"]}],"verification":["test"],"uncertainties":[],"verdict":"fail"}');
	await expect(rt.agent("verify x", { profile: "verifier" })).rejects.toThrow("independent verifier did not pass");
});

test("workflow cache key separates worker profiles", async () => {
	let calls = 0;
	const rt = runtime(PASS, () => { calls++; });
	await rt.agent("inspect x", { label: "same", profile: "scout" });
	await rt.agent("inspect x", { label: "same", profile: "reviewer" });
	expect(calls).toBe(2);
});

test("workflow workers do not write durable evolution state", async () => {
	const home = mkdtempSync(join(tmpdir(), "svelka-workflow-no-evolution-"));
	try {
		process.env.SVELKA_RUNTIME_HOME = home;
		const rt = runtime(PASS);
		await rt.agent("inspect x", { profile: "scout" });
		expect(existsSync(join(home, ".svelka", "evolution", "events.jsonl"))).toBe(false);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("workflow pipeline uses the bounded intelligence worker pool", async () => {
	process.env.SVELKA_WORKFLOW_CONCURRENCY = "2";
	const rt = runtime(PASS);
	let live = 0;
	let peak = 0;
	const result = await rt.pipeline([1, 2, 3, 4, 5], async (item) => {
		peak = Math.max(peak, ++live);
		await Bun.sleep(15);
		live--;
		return item * 2;
	});
	expect(result).toEqual([2, 4, 6, 8, 10]);
	expect(peak).toBe(2);
});

test("makeDispatchWorkflow registers an inspectable workflow SwarmSession and streams tagged progress", async () => {
	clearSessionsForTest();
	const events: ZeusProgressEvent[] = [];
	const dispatch = makeDispatchWorkflow({
		provider: provider(PASS),
		model: "test",
		maxTokens: 256,
		baseRegistry: buildRegistry(),
		baseCtx: { cwd: process.cwd(), env: {}, readFileState: new Map() } as ToolContext,
		onProgress: (ev) => events.push(ev),
	});
	const res = await dispatch('return await agent("scan files", { label: "scanner", profile: "scout" });');
	expect(res.isError).toBeUndefined();
	expect(res.content).toContain("[workflow session ");
	const sessions = listSessions("workflow");
	expect(sessions).toHaveLength(1);
	expect(sessions[0]!.status).toBe("completed");
	expect(sessions[0]!.workers[0]?.type).toBe("scanner");
	expect(events.some((e) => e.source === "workflow" && e.sessionId === sessions[0]!.id && e.phase === "start")).toBe(true);
	expect(events.some((e) => e.source === "workflow" && e.sessionId === sessions[0]!.id && e.phase === "done")).toBe(true);
	clearSessionsForTest();
});
