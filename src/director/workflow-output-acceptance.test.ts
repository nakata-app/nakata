import { expect, test } from "bun:test";
import type { LLMProvider } from "../provider/provider.ts";
import { ToolRegistry } from "../tools/registry.ts";
import { createRuntime } from "./runtime.ts";
import { validateWorkflowOutput } from "./workflow-output.ts";
import { observingProviderFixture } from "../agent/verification-test-fixture.ts";

const schema = { type: "object", properties: { count: { type: "number" } }, required: ["count"] };

function setup(outputs: string[], signal?: AbortSignal, onRequest?: (index: number) => void) {
	let calls = 0;
	const prompts: string[] = [];
	const provider = {
		type: "openai", model: "test",
		async *complete(request: unknown) {
			prompts.push(JSON.stringify(request));
			onRequest?.(calls);
			const text = outputs[Math.min(calls++, outputs.length - 1)]!;
			yield { type: "text", content: text };
			yield { type: "done", stopReason: "stop", usage: { input: 1, output: 1 } };
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["test"]; },
	} as unknown as LLMProvider;
	const runtime = createRuntime({
		provider, model: "test", maxTokens: 256, signal,
		baseRegistry: new ToolRegistry(),
		baseCtx: { cwd: process.cwd(), env: {}, readFileState: new Map() },
	});
	return { runtime, prompts, calls: () => calls };
}

test("malformed JSON fails after one bounded retry and is never cached", async () => {
	const { runtime, calls } = setup(["not JSON"]);
	await expect(runtime.agent("count", { schema })).rejects.toThrow("not valid JSON");
	expect(calls()).toBe(2);
	expect(runtime.getCache().size).toBe(0);
});

test("repair keeps the schema and caches only valid repaired output", async () => {
	const { runtime, calls, prompts } = setup(['{"count":"wrong"}', '{"count":2}']);
	expect(await runtime.agent("count", { schema })).toBe('{"count":2}');
	expect(calls()).toBe(2);
	expect(prompts[1]).toContain("Output MUST be valid JSON matching this schema");
	expect(await runtime.agent("count", { schema })).toBe('{"count":2}');
	expect(calls()).toBe(2);
});

test("repair does not accept a second schema mismatch", async () => {
	const { runtime, calls } = setup(['{"count":"wrong"}']);
	await expect(runtime.agent("count", { schema })).rejects.toThrow("schema validation failed");
	expect(calls()).toBe(2);
	expect(runtime.getCache().size).toBe(0);
});

test("verifier schema cannot bypass the verdict gate", async () => {
	const negative = '{"summary":"failed","claims":[],"verification":[],"uncertainties":["not tested"],"verdict":"fail"}';
	const { runtime, calls } = setup([negative]);
	await expect(runtime.agent("verify", { profile: "verifier", schema: { type: "object" } })).rejects.toThrow("did not pass");
	expect(calls()).toBe(1);
	expect(runtime.getCache().size).toBe(0);
	expect(() => validateWorkflowOutput('{"ok":true}', { type: "object" }, true)).toThrow("EVIDENCE");
});

test("restored invalid cache is evicted rather than returned", async () => {
	const { runtime, calls } = setup(['{"count":1}', '{"count":2}']);
	await runtime.agent("count", { schema });
	const key = [...runtime.getCache().keys()][0]!;
	runtime.getCache().set(key, "not JSON");
	expect(await runtime.agent("count", { schema })).toBe('{"count":2}');
	expect(calls()).toBe(2);
});

test("parent cancellation cannot be hidden by a child signal", async () => {
	const parent = new AbortController();
	parent.abort();
	const { runtime, calls } = setup(['{"count":1}'], parent.signal);
	await expect(runtime.agent("count", { schema, signal: new AbortController().signal })).rejects.toThrow("cancel");
	expect(calls()).toBe(0);
});

test("cancellation after response prevents repair and cache writes", async () => {
	const parent = new AbortController();
	const { runtime, calls } = setup(['{"count":1}'], parent.signal, () => parent.abort());
	await expect(runtime.agent("count", { schema })).rejects.toThrow(/cancel|abort/i);
	expect(calls()).toBe(1);
	expect(runtime.getCache().size).toBe(0);
});

test("a zero admission budget starts no model calls", async () => {
	const { runtime, calls } = setup(['{"count":1}']);
	runtime.budget.total = 0;
	expect(runtime.budget.remaining()).toBe(0);
	await expect(runtime.agent("count", { schema })).rejects.toThrow("budget exhausted");
	expect(calls()).toBe(0);
});

test("observed spend exhausts admission budget for subsequent work", async () => {
	const { runtime, calls } = setup(['{"count":1}']);
	runtime.budget.total = 2;
	await runtime.agent("count", { schema });
	await expect(runtime.agent("count again", { schema })).rejects.toThrow("budget exhausted");
	expect(calls()).toBe(1);
});

test("valid verifier results are not reused from cache", async () => {
 const fixture=observingProviderFixture();
 try {
  const runtime=createRuntime({provider:fixture.provider,model:fixture.provider.model,maxTokens:512,baseRegistry:fixture.registry,baseCtx:fixture.context});
  await runtime.agent("Read the fixture", {profile:"verifier"});
  await runtime.agent("Read the fixture", {profile:"verifier"});
  expect(fixture.reads()).toBe(2);
  expect(fixture.calls()).toBe(4);
  expect(runtime.getCache().size).toBe(0);
 } finally {fixture.close();}
});

test("scout omitting SVELKA_EVIDENCE gets one bounded format-repair turn and succeeds", async () => {
	const valid = 'Findings summary.\nSVELKA_EVIDENCE: {"summary":"mapped gaps","claims":[{"claim":"gap found","evidence":["src/a.ts:1"]}],"verification":["read"],"uncertainties":[]}';
	const { runtime, calls, prompts } = setup(["Findings summary without footer.", valid]);
	const out = await runtime.agent("inspect gaps", { profile: "scout" });
	expect(out).toBe(valid);
	expect(calls()).toBe(2);
	expect(prompts[1]).toContain("omitted the required trailing SVELKA_EVIDENCE");
	expect(prompts[1]).toContain("Findings summary without footer.");
});

test("scout failing SVELKA_EVIDENCE twice rejects without caching", async () => {
	const { runtime, calls } = setup(["still plain prose"]);
	await expect(runtime.agent("inspect gaps", { profile: "scout" })).rejects.toThrow("missing valid SVELKA_EVIDENCE contract");
	expect(calls()).toBe(2);
	expect(runtime.getCache().size).toBe(0);
});

test("parallel accepts eager agent() promises without unhandled rejections when one fails", async () => {
	const valid = 'ok\nSVELKA_EVIDENCE: {"summary":"ok","claims":[{"claim":"ok","evidence":["src/a.ts:1"]}],"verification":["read"],"uncertainties":[]}';
	const provider = {
		type: "openai",
		model: "test",
		async *complete(request: unknown) {
			const serialized = JSON.stringify(request);
			const text = serialized.includes("branch-fail") ? "plain prose without footer" : valid;
			yield { type: "text", content: text };
			yield { type: "done", stopReason: "stop", usage: { input: 1, output: 1 } };
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["test"]; },
	} as unknown as LLMProvider;
	const runtime = createRuntime({
		provider,
		model: "test",
		maxTokens: 256,
		baseRegistry: new ToolRegistry(),
		baseCtx: { cwd: process.cwd(), env: {}, readFileState: new Map() },
	});
	let unhandled = 0;
	const onUnhandled = () => { unhandled++; };
	process.on("unhandledRejection", onUnhandled);
	try {
		const results = await runtime.parallel([
			runtime.agent("branch-fail", { profile: "scout" }),
			runtime.agent("branch-ok", { profile: "scout" }),
		]);
		await Bun.sleep(20);
		expect(results).toEqual([null, valid]);
		expect(unhandled).toBe(0);
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
});
