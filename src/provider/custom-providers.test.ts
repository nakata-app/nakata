import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	customProviderModels,
	matchCustomProvider,
	resetCustomProvidersCacheForTest,
	resolveCustomProviderKeys,
} from "./custom-providers.ts";
import {
	createProvider,
	credentialsMessage,
	hasCredentials,
	modelCatalog,
	modelCatalogDisplayName,
	resolveProviderConfig,
} from "./index.ts";
import { withFallback } from "../agent/fallback.ts";
import { prepareOpenAIWire } from "./openai-wire.ts";
import { resolveCompactionThreshold } from "../agent/compaction.ts";
import { prepareProviderWorkingSet } from "../agent/engine-working-set.ts";
import { LocalToolOperationManager } from "../agent/operation-runtime.ts";
import { createTurnGuardState } from "../agent/turn-guard.ts";
import type { LLMProvider } from "./provider.ts";
import type { ConversationMessage } from "../types/core.ts";

const tempDirs: string[] = [];
const prevNakataHome = process.env.NAKATA_RUNTIME_HOME;
const prevHome = process.env.SVELKA_RUNTIME_HOME;
const prevKey = process.env.TEST_CUSTOM_GW_KEY;

function makeTempHome(): string {
	const dir = mkdtempSync(join(tmpdir(), "nakata-custom-prov-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	resetCustomProvidersCacheForTest();
	if (prevNakataHome === undefined) delete process.env.NAKATA_RUNTIME_HOME;
	else process.env.NAKATA_RUNTIME_HOME = prevNakataHome;
	if (prevHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
	else process.env.SVELKA_RUNTIME_HOME = prevHome;
	if (prevKey === undefined) delete process.env.TEST_CUSTOM_GW_KEY;
	else process.env.TEST_CUSTOM_GW_KEY = prevKey;
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("custom-providers", () => {
	test("missing config returns empty catalog and no match", () => {
		const home = makeTempHome();
		expect(customProviderModels(home)).toEqual([]);
		expect(matchCustomProvider("mygw/glm-5.3", home)).toBeUndefined();
	});

	test("loads models from custom-providers.json and exposes them in modelCatalog()", () => {
		const home = makeTempHome();
		mkdirSync(join(home, ".svelka"), { recursive: true });
		writeFileSync(
			join(home, ".svelka", "custom-providers.json"),
			JSON.stringify({
				providers: {
					mygw: {
						baseUrl: "https://gw.example.com/v1/",
						apiKeyEnv: "TEST_CUSTOM_GW_KEY",
						stripPrefix: true,
						models: ["glm-5.3", "qwen3.8-flash-next"],
					},
					noprefix: {
						baseUrl: "https://np.example.com/v1",
						stripPrefix: false,
						models: ["vendor/model-a"],
					},
				},
			}),
		);
		process.env.NAKATA_RUNTIME_HOME = home;
		process.env.SVELKA_RUNTIME_HOME = home;
		process.env.TEST_CUSTOM_GW_KEY = "sk-test-123";
		resetCustomProvidersCacheForTest();

		const catalog = modelCatalog();
		expect(catalog).toContain("mygw/glm-5.3");
		expect(catalog).toContain("mygw/qwen3.8-flash-next");
		expect(catalog).toContain("noprefix/vendor/model-a");

		const match = matchCustomProvider("mygw/glm-5.3");
		expect(match?.wireModel).toBe("glm-5.3");
		expect(match?.config.baseUrl).toBe("https://gw.example.com/v1");

		const noStrip = matchCustomProvider("noprefix/vendor/model-a");
		expect(noStrip?.wireModel).toBe("noprefix/vendor/model-a");

		const wire = prepareOpenAIWire(
			{
				model: "mygw/glm-5.3",
				systemPrompt: "sys",
				messages: [{ type: "user", content: "hi" }],
				tools: [],
				maxTokens: 1024,
			},
			{ providerType: "custom", baseURL: "https://gw.example.com/v1" },
		);
		expect(wire.wireModel).toBe("glm-5.3");
		expect(wire.buildBody(undefined).model).toBe("glm-5.3");

		const resolved = resolveProviderConfig("mygw/glm-5.3", { explicit: true });
		expect(resolved.type).toBe("custom");
		expect(resolved.baseUrl).toBe("https://gw.example.com/v1");
		expect(resolved.apiKey).toBe("sk-test-123");
		expect(resolved.explicit).toBe(true);
		expect(hasCredentials(resolved)).toBe(true);
	});

	test("falls back to keys.json entry and gives specific error when missing", () => {
		const home = makeTempHome();
		writeFileSync(
			join(home, "custom-providers.json"),
			JSON.stringify({
				providers: {
					mygw: {
						baseUrl: "https://gw.example.com/v1",
						apiKeyEnv: "TEST_CUSTOM_GW_KEY",
						models: ["glm-5.3"],
					},
				},
			}),
		);
		process.env.NAKATA_RUNTIME_HOME = home;
		process.env.SVELKA_RUNTIME_HOME = home;
		delete process.env.TEST_CUSTOM_GW_KEY;
		resetCustomProvidersCacheForTest();

		const missingCfg = resolveProviderConfig("mygw/glm-5.3", { explicit: true });
		expect(hasCredentials(missingCfg)).toBe(false);
		expect(credentialsMessage(missingCfg)).toContain("TEST_CUSTOM_GW_KEY");
		expect(credentialsMessage(missingCfg)).toContain("mygw");

		writeFileSync(
			join(home, "keys.json"),
			JSON.stringify({ providers: { mygw: ["sk-from-keystore"] } }),
		);
		const match = matchCustomProvider("mygw/glm-5.3", home)!;
		expect(resolveCustomProviderKeys("mygw", match.config, {}, home)).toEqual([
			"sk-from-keystore",
		]);
	});

	test("passes provider routing rules from custom-providers.json onto OpenAI wire body", () => {
		const home = makeTempHome();
		const routing = {
			only: ["fireworks/spot/flex", "modelrun/fp4"],
			order: ["fireworks/spot/flex", "modelrun/fp4"],
			allow_fallbacks: false,
		};
		writeFileSync(
			join(home, "custom-providers.json"),
			JSON.stringify({
				providers: {
					orcache: {
						baseUrl: "https://openrouter.ai/api/v1",
						apiKeyEnv: "TEST_CUSTOM_GW_KEY",
						stripPrefix: true,
						provider: routing,
						models: ["deepseek/deepseek-v4.1-flash-1214"],
					},
					plain: {
						baseUrl: "https://openrouter.ai/api/v1",
						apiKeyEnv: "TEST_CUSTOM_GW_KEY",
						stripPrefix: true,
						models: ["deepseek/deepseek-v4.1-flash-1214"],
					},
				},
			}),
		);
		process.env.NAKATA_RUNTIME_HOME = home;
		process.env.SVELKA_RUNTIME_HOME = home;
		process.env.TEST_CUSTOM_GW_KEY = "sk-test-or";
		resetCustomProvidersCacheForTest();

		const routedWire = prepareOpenAIWire(
			{
				model: "orcache/deepseek/deepseek-v4.1-flash-1214",
				systemPrompt: "sys",
				messages: [{ type: "user", content: "hi" }],
				tools: [],
				maxTokens: 1024,
			},
			{ providerType: "custom", baseURL: "https://openrouter.ai/api/v1" },
		);
		expect(routedWire.wireModel).toBe("deepseek/deepseek-v4.1-flash-1214");
		expect((routedWire.buildBody(undefined) as unknown as Record<string, unknown>).provider).toEqual(routing);

		const plainWire = prepareOpenAIWire(
			{
				model: "plain/deepseek/deepseek-v4.1-flash-1214",
				systemPrompt: "sys",
				messages: [{ type: "user", content: "hi" }],
				tools: [],
				maxTokens: 1024,
			},
			{ providerType: "custom", baseURL: "https://openrouter.ai/api/v1" },
		);
		expect("provider" in (plainWire.buildBody(undefined) as unknown as Record<string, unknown>)).toBe(false);
	});

	test("honors contextWindow and compactThreshold from custom-providers.json across working-set and compaction seams", async () => {
		const home = makeTempHome();
		writeFileSync(
			join(home, "custom-providers.json"),
			JSON.stringify({
				providers: {
					orcache: {
						baseUrl: "https://openrouter.ai/api/v1",
						apiKeyEnv: "TEST_CUSTOM_GW_KEY",
						stripPrefix: true,
						contextWindow: 360_000,
						compactThreshold: 280_000,
						models: ["deepseek/deepseek-v4.1-flash-1214"],
					},
					badwin: {
						baseUrl: "https://openrouter.ai/api/v1",
						apiKeyEnv: "TEST_CUSTOM_GW_KEY",
						contextWindow: -5,
						compactThreshold: "nope",
						models: ["deepseek/deepseek-v4.1-flash-1214"],
					},
				},
			}),
		);
		process.env.NAKATA_RUNTIME_HOME = home;
		process.env.SVELKA_RUNTIME_HOME = home;
		process.env.TEST_CUSTOM_GW_KEY = "sk-test-or";
		resetCustomProvidersCacheForTest();

		const match = matchCustomProvider("orcache/deepseek/deepseek-v4.1-flash-1214");
		expect(match?.config.contextWindow).toBe(360_000);
		expect(match?.config.compactThreshold).toBe(280_000);
		expect(matchCustomProvider("badwin/deepseek/deepseek-v4.1-flash-1214")?.config.contextWindow).toBeUndefined();
		expect(matchCustomProvider("badwin/deepseek/deepseek-v4.1-flash-1214")?.config.compactThreshold).toBeUndefined();

		// resolveCompactionThreshold uses custom compactThreshold, but still clamps to a smaller modelWindow
		expect(resolveCompactionThreshold({ model: "orcache/deepseek/deepseek-v4.1-flash-1214" })).toBe(280_000);
		expect(
			resolveCompactionThreshold({
				model: "orcache/deepseek/deepseek-v4.1-flash-1214",
				modelWindow: 64_000,
			}),
		).toBe(Math.floor(64_000 * 0.85));
		expect(
			resolveCompactionThreshold({
				model: "orcache/deepseek/deepseek-v4.1-flash-1214",
				thresholdTokens: 50_000,
			}),
		).toBe(50_000);

		// Seam check: ~160k-token working set (400k chars / 2.5) fits untouched on 360k orcache,
		// whereas the same history gets evicted on a default 150k provider.
		const messages: ConversationMessage[] = [{ type: "user", content: "initial request" }];
		for (let i = 0; i < 8; i++) {
			messages.push({
				type: "assistant",
				content: `step ${i}`,
				toolCalls: [{ id: `c${i}`, name: "Read", input: { file_path: `/f${i}.ts` } }],
			});
			messages.push({
				type: "tool_result",
				toolCallId: `c${i}`,
				toolName: "Read",
				content: `chunk-${i}-` + "x".repeat(50_000),
			});
		}
		const fakeProvider = {} as LLMProvider;
		const runSeam = async (model: string) =>
			prepareProviderWorkingSet({
				opts: {
					provider: fakeProvider,
					systemPrompt: "sys",
					model,
					maxTokens: 16_384,
					tools: [],
					messages,
					executeTool: async () => ({ content: "" }),
				},
				messages: messages.slice(),
				guard: createTurnGuardState(16_384),
				operationManager: new LocalToolOperationManager(),
				deferredSteering: undefined,
				deferredSystems: undefined,
				lastInput: 100_000,
				inputBudgetFinalizing: false,
				wallClockFinalizing: false,
				reconcileOnlyNextAttempt: false,
				contextOverflowScale: 1,
				workingSetSummaryPending: false,
				workingSetSummaryDisabled: false,
			});

		const orcacheOut = await runSeam("orcache/deepseek/deepseek-v4.1-flash-1214");
		expect(orcacheOut.messages.length).toBe(messages.length);
		expect(orcacheOut.messages[0]?.content).toBe("initial request");

		const defaultOut = await runSeam("badwin/deepseek/deepseek-v4.1-flash-1214");
		expect(defaultOut.messages[0]?.content).toContain("[Context budget:");
	});

	test("applies per-model modelProviders routing overrides on OpenAI wire body and falls back to provider default", () => {
		const home = makeTempHome();
		mkdirSync(join(home, ".svelka"), { recursive: true });
		writeFileSync(
			join(home, ".svelka", "custom-providers.json"),
			JSON.stringify({
				providers: {
					orcache: {
						baseUrl: "https://openrouter.ai/api/v1",
						apiKeyEnv: "TEST_CUSTOM_GW_KEY",
						stripPrefix: true,
						provider: {
							only: ["fireworks/spot/flex", "fireworks/flex", "modelrun/fp4"],
							order: ["fireworks/spot/flex", "fireworks/flex", "modelrun/fp4"],
							allow_fallbacks: false,
						},
						modelProviders: {
							"tencent/hy4.1-flash": {
								only: ["tencent/fp8", "deepinfra/fp4"],
								order: ["tencent/fp8", "deepinfra/fp4"],
								allow_fallbacks: false,
							},
							"xiaomi/mimo-v2.6-flash": {
								only: ["xiaomi/fp8", "venice/fp8"],
								order: ["xiaomi/fp8", "venice/fp8"],
								allow_fallbacks: false,
							},
						},
						models: [
							"deepseek/deepseek-v4.1-flash-1214",
							"tencent/hy4.1-flash",
							"xiaomi/mimo-v2.6-flash",
						],
					},
				},
			}),
		);
		process.env.NAKATA_RUNTIME_HOME = home;
		process.env.SVELKA_RUNTIME_HOME = home;
		process.env.TEST_CUSTOM_GW_KEY = "sk-or-test";
		resetCustomProvidersCacheForTest();

		const hyWire = prepareOpenAIWire(
			{
				model: "orcache/tencent/hy4.1-flash",
				systemPrompt: "sys",
				messages: [{ type: "user", content: "hi" }],
				tools: [],
				maxTokens: 1024,
			},
			{ providerType: "custom", baseURL: "https://openrouter.ai/api/v1" },
		);
		const hyBody = hyWire.buildBody(undefined) as unknown as {
			model: string;
			provider?: { only?: string[]; order?: string[]; allow_fallbacks?: boolean };
		};
		expect(hyBody.model).toBe("tencent/hy4.1-flash");
		expect(hyBody.provider).toEqual({
			only: ["tencent/fp8", "deepinfra/fp4"],
			order: ["tencent/fp8", "deepinfra/fp4"],
			allow_fallbacks: false,
		});

		const dsWire = prepareOpenAIWire(
			{
				model: "orcache/deepseek/deepseek-v4.1-flash-1214",
				systemPrompt: "sys",
				messages: [{ type: "user", content: "hi" }],
				tools: [],
				maxTokens: 1024,
			},
			{ providerType: "custom", baseURL: "https://openrouter.ai/api/v1" },
		);
		const dsBody = dsWire.buildBody(undefined) as unknown as {
			model: string;
			provider?: { only?: string[] };
		};
		expect(dsBody.model).toBe("deepseek/deepseek-v4.1-flash-1214");
		expect(dsBody.provider?.only).toEqual([
			"fireworks/spot/flex",
			"fireworks/flex",
			"modelrun/fp4",
		]);
	});

	test("preserves provider routing across createProvider prefix-stripping and withFallback over real HTTP", async () => {
		const home = makeTempHome();
		mkdirSync(join(home, ".nakata"), { recursive: true });
		process.env.NAKATA_RUNTIME_HOME = home;
		process.env.SVELKA_RUNTIME_HOME = home;
		process.env.TEST_CUSTOM_GW_KEY = "sk-or-test-live";
		resetCustomProvidersCacheForTest();

		const capturedBodies: Array<Record<string, unknown>> = [];
		const srv = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			async fetch(req) {
				capturedBodies.push((await req.json()) as Record<string, unknown>);
				const sse = [
					'data: {"id":"cmpl-1","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}\n\n',
					'data: {"id":"cmpl-1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":1}}\n\n',
					"data: [DONE]\n\n",
				].join("");
				return new Response(sse, {
					status: 200,
					headers: { "Content-Type": "text/event-stream" },
				});
			},
		});
		try {
			const baseUrl = `http://127.0.0.1:${srv.port}/v1`;
			writeFileSync(
				join(home, ".nakata", "custom-providers.json"),
				JSON.stringify({
					providers: {
						orcache: {
							baseUrl,
							apiKeyEnv: "TEST_CUSTOM_GW_KEY",
							stripPrefix: true,
							provider: { only: ["fireworks/spot/flex"], order: ["fireworks/spot/flex"], allow_fallbacks: false },
							modelProviders: {
								"deepseek/deepseek-v4.1-flash-1214": {
									only: ["baidu", "modelrun/fp4", "ornn/fp8"],
									order: ["baidu", "modelrun/fp4", "ornn/fp8"],
									allow_fallbacks: false,
								},
							},
							models: ["deepseek/deepseek-v4.1-flash-1214"],
						},
					},
				}),
			);
			resetCustomProvidersCacheForTest();

			const cfg = resolveProviderConfig("orcache/deepseek/deepseek-v4.1-flash-1214");
			const primary = createProvider(cfg);
			expect(primary.model).toBe("deepseek/deepseek-v4.1-flash-1214");
			const wrapped = withFallback([primary]);

			for await (const _ev of wrapped.complete({
				model: "orcache/deepseek/deepseek-v4.1-flash-1214",
				systemPrompt: "sys",
				messages: [{ type: "user", content: "ping" }],
				tools: [],
				maxTokens: 64,
			})) {
				// drain
			}

			expect(capturedBodies).toHaveLength(1);
			expect(capturedBodies[0]?.model).toBe("deepseek/deepseek-v4.1-flash-1214");
			expect(capturedBodies[0]?.provider).toEqual({
				only: ["baidu", "modelrun/fp4", "ornn/fp8"],
				order: ["baidu", "modelrun/fp4", "ornn/fp8"],
				allow_fallbacks: false,
			});
		} finally {
			srv.stop(true);
		}
	});

	test("applies configured OpenRouter modelProviders routing even on bare slug without orcache prefix", () => {
		const home = makeTempHome();
		mkdirSync(join(home, ".nakata"), { recursive: true });
		writeFileSync(
			join(home, ".nakata", "custom-providers.json"),
			JSON.stringify({
				providers: {
					orcache: {
						baseUrl: "https://openrouter.ai/api/v1",
						apiKeyEnv: "TEST_CUSTOM_GW_KEY",
						stripPrefix: true,
						modelProviders: {
							"deepseek/deepseek-v4.1-flash-1214": {
								only: ["baidu", "modelrun/fp4", "ornn/fp8"],
								order: ["baidu", "modelrun/fp4", "ornn/fp8"],
								allow_fallbacks: false,
							},
						},
						models: ["deepseek/deepseek-v4.1-flash-1214"],
					},
				},
			}),
		);
		process.env.NAKATA_RUNTIME_HOME = home;
		process.env.SVELKA_RUNTIME_HOME = home;
		resetCustomProvidersCacheForTest();

		const bareWire = prepareOpenAIWire(
			{
				model: "deepseek/deepseek-v4.1-flash-1214",
				systemPrompt: "sys",
				messages: [{ type: "user", content: "hi" }],
				tools: [],
				maxTokens: 256,
			},
			{ providerType: "openrouter", baseURL: "https://openrouter.ai/api/v1" },
		);
		const body = bareWire.buildBody(undefined) as unknown as {
			model: string;
			provider?: { only?: string[]; order?: string[]; allow_fallbacks?: boolean };
		};
		expect(body.model).toBe("deepseek/deepseek-v4.1-flash-1214");
		expect(body.provider).toEqual({
			only: ["baidu", "modelrun/fp4", "ornn/fp8"],
			order: ["baidu", "modelrun/fp4", "ornn/fp8"],
			allow_fallbacks: false,
		});
	});

	test("applies defaultModelEffort and effectiveMaxTokens to custom provider configs", () => {
		const home = makeTempHome();
		const prevEffort = process.env.SVELKA_EFFORT;
		const prevNakataEffort = process.env.NAKATA_EFFORT;
		delete process.env.SVELKA_EFFORT;
		delete process.env.NAKATA_EFFORT;
		mkdirSync(join(home, ".nakata"), { recursive: true });
		writeFileSync(
			join(home, ".nakata", "custom-providers.json"),
			JSON.stringify({
				providers: {
					oropenrouter: {
						baseUrl: "https://openrouter.ai/api/v1",
						apiKeyEnv: "TEST_CUSTOM_GW_KEY",
						stripPrefix: true,
						models: ["deepseek/deepseek-v4.1-flash-1214"],
					},
				},
			}),
		);
		process.env.NAKATA_RUNTIME_HOME = home;
		process.env.SVELKA_RUNTIME_HOME = home;
		process.env.TEST_CUSTOM_GW_KEY = "sk-test-123";
		resetCustomProvidersCacheForTest();

		try {
			const cfg = resolveProviderConfig("oropenrouter/deepseek/deepseek-v4.1-flash-1214");
			expect(cfg.reasoningEffort).toBe("low");
			expect(cfg.maxTokens).toBeGreaterThanOrEqual(16384);

			const wire = prepareOpenAIWire(
				{
					model: "deepseek/deepseek-v4.1-flash-1214",
					systemPrompt: "sys",
					messages: [{ type: "user", content: "hi" }],
					tools: [],
					maxTokens: cfg.maxTokens ?? 8192,
				},
				{
					providerType: cfg.type,
					baseURL: cfg.baseUrl ?? "https://openrouter.ai/api/v1",
					configEffort: cfg.reasoningEffort,
				},
			);
			const body = wire.buildBody(undefined) as unknown as {
				reasoning?: { max_tokens?: number };
			};
			expect(body.reasoning).toEqual({ max_tokens: 512 });
		} finally {
			if (prevEffort === undefined) delete process.env.SVELKA_EFFORT;
			else process.env.SVELKA_EFFORT = prevEffort;
			if (prevNakataEffort === undefined) delete process.env.NAKATA_EFFORT;
			else process.env.NAKATA_EFFORT = prevNakataEffort;
		}
	});

	test("modelCatalogDisplayName appends custom provider route order so picker search matches baidu", () => {
		const home = makeTempHome();
		mkdirSync(join(home, ".nakata"), { recursive: true });
		writeFileSync(
			join(home, ".nakata", "custom-providers.json"),
			JSON.stringify({
				providers: {
					orcache: {
						baseUrl: "https://openrouter.ai/api/v1",
						apiKeyEnv: "TEST_CUSTOM_GW_KEY",
						stripPrefix: true,
						provider: { order: ["modelrun/fp4"], allow_fallbacks: false },
						modelProviders: {
							"deepseek/deepseek-v4.1-flash-1214": {
								only: ["baidu", "modelrun/fp4"],
								order: ["baidu", "modelrun/fp4"],
								allow_fallbacks: false,
							},
						},
						models: [
							"deepseek/deepseek-v4.1-flash-1214",
							"tencent/hy4.1-flash",
						],
					},
				},
			}),
		);
		process.env.NAKATA_RUNTIME_HOME = home;
		process.env.SVELKA_RUNTIME_HOME = home;
		resetCustomProvidersCacheForTest();

		expect(
			modelCatalogDisplayName("orcache/deepseek/deepseek-v4.1-flash-1214"),
		).toBe("orcache/deepseek/deepseek-v4.1-flash-1214  · baidu, modelrun/fp4");
		expect(modelCatalogDisplayName("orcache/tencent/hy4.1-flash")).toBe(
			"orcache/tencent/hy4.1-flash  · modelrun/fp4",
		);
		expect(modelCatalogDisplayName("deepseek-v4.1-flash")).toBe(
			"deepseek-v4.1-flash",
		);
	});
});
