import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeAgentRunner } from "../agent/subagent.ts";
import { buildRegistry } from "../cli/registry-setup.ts";
import { resetCustomProvidersCacheForTest } from "../provider/custom-providers.ts";
import { resolveWorkerProvider } from "../provider/index.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { ToolContext } from "../tools/types.ts";
import { wireDirectors } from "./wire.ts";
import type { ZeusProgressEvent } from "./zeus.ts";

function provider(): LLMProvider {
	return {
		type: "openai",
		model: "test",
		async *complete() {
			yield { type: "text", content: "done reading" };
			yield { type: "done", stopReason: "stop" };
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["test"]; },
	} as unknown as LLMProvider;
}

function wire(onProgress?: (event: ZeusProgressEvent) => void): { ctx: ToolContext; cleanup: () => void } {
	const cwd = mkdtempSync(join(tmpdir(), "nakata-wire-test-"));
	const ctx = { cwd, env: {}, readFileState: new Map() } as ToolContext;
	wireDirectors({
		ctx, provider: provider(), model: "test", maxTokens: 100, registry: buildRegistry(),
		permission: undefined, hooks: undefined, signal: undefined, onProgress,
	});
	return { ctx, cleanup: () => rmSync(cwd, { recursive: true, force: true }) };
}

test("wireDirectors installs every director dispatcher on the context", () => {
	const { ctx, cleanup } = wire();
	try {
		for (const key of ["dispatchZeus", "dispatchZeusBackground", "joinZeus", "dispatchNest", "dispatchFleet", "dispatchWorkflow"] as const) {
			expect(typeof ctx[key]).toBe("function");
		}
	} finally {
		cleanup();
	}
});

test("Zeus progress reaches the listener tagged with source zeus", async () => {
	const events: Array<ZeusProgressEvent & { source?: string }> = [];
	const { ctx, cleanup } = wire((event) => events.push(event));
	try {
		await ctx.dispatchZeus!([{ type: "reader", task: "read src/a.ts" }]);
		expect(events.length).toBeGreaterThan(0);
		expect(events.every((event) => event.source === "zeus")).toBe(true);
	} finally {
		cleanup();
	}
});

test("background Zeus progress is tagged with source zeus too", async () => {
	const events: Array<ZeusProgressEvent & { source?: string }> = [];
	const { ctx, cleanup } = wire((event) => events.push(event));
	try {
		const { sessionId } = ctx.dispatchZeusBackground!([{ type: "reader", task: "read src/a.ts" }]);
		await ctx.joinZeus!(sessionId);
		expect(events.length).toBeGreaterThan(0);
		expect(events.every((event) => event.source === "zeus")).toBe(true);
	} finally {
		cleanup();
	}
});

test("wireDirectors routes Nest and Fleet workers to zeusWorkerModel instead of the flagship main model", async () => {
	const seenModels: string[] = [];
	const trackingProvider: LLMProvider = {
		type: "openai",
		model: "gpt-6-astra",
		async *complete(req: { model: string }) {
			seenModels.push(req.model);
			yield { type: "text", content: "worker done" };
			yield { type: "done", stopReason: "stop" };
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["gpt-6-astra", "gpt-6-luna"]; },
	} as unknown as LLMProvider;

	const prevZeus = process.env.SVELKA_ZEUS_MODEL;
	const prevSmall = process.env.SVELKA_SMALL_FAST_MODEL;
	const cwd = mkdtempSync(join(tmpdir(), "nakata-wire-nest-"));
	delete process.env.SVELKA_ZEUS_MODEL;
	delete process.env.SVELKA_SMALL_FAST_MODEL;
	try {
		const ctx = { cwd, env: {}, readFileState: new Map() } as ToolContext;
		wireDirectors({
			ctx,
			provider: trackingProvider,
			model: "gpt-6-astra",
			maxTokens: 100,
			registry: buildRegistry(),
			permission: undefined,
			hooks: undefined,
			signal: undefined,
		});
		await ctx.dispatchNest!([{ type: "nest-reader", task: "check src/a.ts" }]);
		expect(seenModels).toContain("gpt-6-luna");
		expect(seenModels).not.toContain("gpt-6-astra");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
		if (prevZeus === undefined) delete process.env.SVELKA_ZEUS_MODEL;
		else process.env.SVELKA_ZEUS_MODEL = prevZeus;
		if (prevSmall === undefined) delete process.env.SVELKA_SMALL_FAST_MODEL;
		else process.env.SVELKA_SMALL_FAST_MODEL = prevSmall;
	}
});

test("resolveWorkerProvider builds a distinct provider for cross-custom-provider worker routing and reuses mainProvider for same-provider models", () => {
	const home = mkdtempSync(join(tmpdir(), "nakata-worker-prov-"));
	const prevNakataHome = process.env.NAKATA_RUNTIME_HOME;
	const prevSvelkaHome = process.env.SVELKA_RUNTIME_HOME;
	const prevOrKey = process.env.TEST_HYBRID_OR_KEY;
	const prevEvrenKey = process.env.TEST_HYBRID_EVREN_KEY;
	try {
		writeFileSync(
			join(home, "custom-providers.json"),
			JSON.stringify({
				providers: {
					orcache: {
						baseUrl: "https://openrouter.ai/api/v1",
						apiKeyEnv: "TEST_HYBRID_OR_KEY",
						stripPrefix: true,
						models: ["deepseek/deepseek-v4.1-flash-1214"],
					},
					evren: {
						baseUrl: "https://evren-llmapi.ssyz.org.tr/v1",
						apiKeyEnv: "TEST_HYBRID_EVREN_KEY",
						stripPrefix: true,
						models: ["deepseek-v4.1-flash"],
					},
				},
			}),
		);
		process.env.NAKATA_RUNTIME_HOME = home;
		process.env.SVELKA_RUNTIME_HOME = home;
		process.env.TEST_HYBRID_OR_KEY = "sk-test-or";
		process.env.TEST_HYBRID_EVREN_KEY = "sk-test-evren";
		resetCustomProvidersCacheForTest();

		const mainProv = provider();
		const same = resolveWorkerProvider(
			mainProv,
			"orcache/deepseek/deepseek-v4.1-flash-1214",
			"orcache/deepseek/deepseek-v4.1-flash-1214",
		);
		expect(same).toBe(mainProv);

		const cross = resolveWorkerProvider(
			mainProv,
			"orcache/deepseek/deepseek-v4.1-flash-1214",
			"evren/deepseek-v4.1-flash",
		);
		expect(cross).not.toBe(mainProv);
		expect(cross.model).toBe("deepseek-v4.1-flash");
	} finally {
		resetCustomProvidersCacheForTest();
		if (prevNakataHome === undefined) delete process.env.NAKATA_RUNTIME_HOME;
		else process.env.NAKATA_RUNTIME_HOME = prevNakataHome;
		if (prevSvelkaHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
		else process.env.SVELKA_RUNTIME_HOME = prevSvelkaHome;
		if (prevOrKey === undefined) delete process.env.TEST_HYBRID_OR_KEY;
		else process.env.TEST_HYBRID_OR_KEY = prevOrKey;
		if (prevEvrenKey === undefined) delete process.env.TEST_HYBRID_EVREN_KEY;
		else process.env.TEST_HYBRID_EVREN_KEY = prevEvrenKey;
		rmSync(home, { recursive: true, force: true });
	}
});

test("subagent routes readOnly workers to zeusWorkerModel while keeping coding write workers on main model", async () => {
	const seen: Array<{ prompt: string; model: string }> = [];
	const trackingProvider: LLMProvider = {
		type: "openai",
		model: "gpt-6-astra",
		async *complete(req: { model: string; messages: Array<{ content: string }> }) {
			seen.push({ prompt: req.messages[0]?.content ?? "", model: req.model });
			yield { type: "text", content: "done" };
			yield { type: "done", stopReason: "end_turn" };
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["gpt-6-astra", "gpt-6-luna"]; },
	} as unknown as LLMProvider;

	const prevNakataZeus = process.env.NAKATA_ZEUS_MODEL;
	const prevSvelkaZeus = process.env.SVELKA_ZEUS_MODEL;
	process.env.NAKATA_ZEUS_MODEL = "gpt-6-luna";
	delete process.env.SVELKA_ZEUS_MODEL;
	try {
		const runner = makeAgentRunner({
			provider: trackingProvider,
			model: "gpt-6-astra",
			maxTokens: 128,
			baseRegistry: buildRegistry(),
			baseCtx: { cwd: process.cwd(), env: {}, readFileState: new Map() } as ToolContext,
			buildSystemPrompt: async () => "sys",
		});
		await runner.spawn({ prompt: "read-only scan", readOnly: true });
		await runner.spawn({ prompt: "coding mutation", readOnly: false });

		expect(seen.find((s) => s.prompt.includes("read-only scan"))?.model).toBe("gpt-6-luna");
		expect(seen.find((s) => s.prompt.includes("coding mutation"))?.model).toBe("gpt-6-astra");
	} finally {
		if (prevNakataZeus === undefined) delete process.env.NAKATA_ZEUS_MODEL;
		else process.env.NAKATA_ZEUS_MODEL = prevNakataZeus;
		if (prevSvelkaZeus === undefined) delete process.env.SVELKA_ZEUS_MODEL;
		else process.env.SVELKA_ZEUS_MODEL = prevSvelkaZeus;
	}
});
