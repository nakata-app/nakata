import { expect, test } from "bun:test";
import { buildRegistry } from "../cli/registry-setup.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { ToolContext } from "./types.ts";
import { zeusTool } from "./zeus.ts";
import { makeDispatchZeus } from "../director/zeus.ts";
import { MAX_ZEUS_PER_DISPATCH, ZEUS_READONLY_PROFILE_NAMES } from "../director/profiles.ts";

const provider = {
	type: "openai",
	model: "test",
	async *complete() {
		yield { type: "text", content: "SUMMARY: ok\nCONFIDENCE: 80\nCLAIM: x\nEVIDENCE: src/x.ts:1" };
		yield { type: "done", stopReason: "stop" };
	},
	async completeSync() { return ""; },
	async healthCheck() { return true; },
	async listModels() { return ["test"]; },
} as unknown as LLMProvider;

test("public Zeus profile set excludes mutation workers", () => {
	expect(ZEUS_READONLY_PROFILE_NAMES).not.toContain("editor");
	expect(ZEUS_READONLY_PROFILE_NAMES).toContain("verifier");
});

test("Zeus tool rejects editor before dispatch", async () => {
	let called = false;
	const ctx = {
		cwd: process.cwd(), env: {}, readFileState: new Map(),
		dispatchZeus: async () => { called = true; return { content: "should not run" }; },
	} as unknown as ToolContext;
	const result = await zeusTool.execute({ tasks: [{ type: "editor", task: "modify x" }] }, ctx);
	expect(result.isError).toBe(true);
	expect(called).toBe(false);
});

test("internal Zeus dispatch also fails closed on editor tasks", async () => {
	const dispatch = makeDispatchZeus({
		provider, model: "test", maxTokens: 128,
		baseRegistry: buildRegistry(),
		baseCtx: { cwd: process.cwd(), env: {}, readFileState: new Map() } as ToolContext,
	});
	const result = await dispatch([{ type: "editor", task: "modify x" }]);
	expect(result.isError).toBe(true);
	expect(result.content).toContain("SwarmStart");
});

test("Zeus dispatch width follows the shared intelligence plan", async () => {
	const totals: number[] = [];
	const dispatch = makeDispatchZeus({
		provider, model: "test", maxTokens: 128,
		baseRegistry: buildRegistry(),
		baseCtx: { cwd: process.cwd(), env: {}, readFileState: new Map() } as ToolContext,
		onProgress: (ev) => { if (ev.phase === "start") totals.push(ev.total); },
	});
	const result = await dispatch([
		{ type: "scout", task: "map auth routes" },
		{ type: "searcher", task: "search login terms" },
		{ type: "reader", task: "read auth entry" },
	]);
	expect(result.isError).toBe(false);
	expect(totals).toEqual([3, 3, 3]);
});

test("Zeus dispatch rejects fan-out above the shared concurrency budget", async () => {
	const dispatch = makeDispatchZeus({
		provider, model: "test", maxTokens: 128,
		baseRegistry: buildRegistry(),
		baseCtx: { cwd: process.cwd(), env: {}, readFileState: new Map() } as ToolContext,
	});
	const tasks = Array.from({ length: MAX_ZEUS_PER_DISPATCH + 1 }, (_, i) => ({ type: "scout", task: `probe ${i}` }));
	const result = await dispatch(tasks);
	expect(result.isError).toBe(true);
	expect(result.content).toContain("too many Zeus tasks");
});
