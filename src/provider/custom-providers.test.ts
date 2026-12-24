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
	credentialsMessage,
	hasCredentials,
	modelCatalog,
	resolveProviderConfig,
} from "./index.ts";
import { prepareOpenAIWire } from "./openai-wire.ts";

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
});
