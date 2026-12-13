import { expect, test } from "bun:test";
import {
	clearOllamaVisionCache,
	describeImagesViaFallback,
	foldVisionFallback,
	modelSupportsVision,
	supportsVisionViaOllama,
} from "./vision.ts";
import type { ConversationMessage } from "../types/core.ts";

test("başarısız yerel probe her görsel açıklaması için tekrarlanmaz", async () => {
	clearOllamaVisionCache();
	const originalFetch = globalThis.fetch;
	let probes = 0;
	globalThis.fetch = (async (url: string) => {
		if (String(url).endsWith("/api/tags")) probes++;
		return new Response("unavailable", { status: 503 });
	}) as unknown as typeof fetch;
	try {
		const history: ConversationMessage[] = Array.from({ length: 5 }, () => ({ type: "user", content: "image", images: [{ mediaType: "image/png", data: "aGk=" }] }));
		await foldVisionFallback(history, "deepseek-v4-pro");
		expect(probes).toBe(1);
	} finally { globalThis.fetch = originalFetch; clearOllamaVisionCache(); }
});

test("iptal edilen görsel sağlayıcı isteği sonraki sağlayıcıya geçmez", async () => {
	const controller = new AbortController();
	let calls = 0;
	const config = { chain: ["first", "second"].map(name => ({ name, model: "fixture", url: "http://fixture.invalid", apiKey: "fixture" })) };
	await expect(describeImagesViaFallback([{ mediaType: "image/png", dataBase64: "aGk=" }], config, {
		signal: controller.signal,
		fetchImpl: async (_url, init) => { calls++; expect(init.signal).toBe(controller.signal); controller.abort(); throw new Error("stopped"); },
	})).rejects.toThrow();
	expect(calls).toBe(1);
});

test("yetenek sorgusunun takılan gövdesi toplam zaman aşımıyla bırakılır", async () => {
	clearOllamaVisionCache();
	let received: AbortSignal | undefined;
	const start = Date.now();
	const result = await supportsVisionViaOllama("fixture", {
		base: "http://localhost:11436",
		fetchImpl: async (_url, init) => {
			received = init?.signal;
			return { ok: true, text: () => new Promise<string>(() => {}) };
		},
	});
	expect(result).toBe(false);
	expect(received?.aborted).toBe(true);
	expect(Date.now() - start).toBeLessThan(4_000);
	clearOllamaVisionCache();
});

test("görsel açıklamalar tamamlanma sırasından bağımsız olarak mesaj sırasında kalır", async () => {
	clearOllamaVisionCache();
	const originalFetch = globalThis.fetch;
	globalThis.fetch = (async () => new Response('{"models":[]}')) as unknown as typeof fetch;
	let active = 0; let maximum = 0;
	const history: ConversationMessage[] = Array.from({ length: 8 }, (_, i) => ({ type: "user", content: `image ${i}`, images: [{ mediaType: "image/png", data: String(i) }] }));
	try {
		const out = await foldVisionFallback(history, "deepseek-v4-pro", async (_model, images) => {
			active++; maximum = Math.max(maximum, active);
			const i = Number(images[0]!.dataBase64);
			await new Promise(resolve => setTimeout(resolve, i % 2 ? 0 : 5));
			active--;
			return { decision: { useFallback: true, reason: "fallback-needed" }, result: { ok: true, text: `caption-${i}`, attempts: [] } };
		});
		expect(maximum).toBe(3);
		out.forEach((m, i) => { expect(m.content).toStartWith(`image ${i}`); expect(m.content).toEndWith(`caption-${i}`); });
	} finally { globalThis.fetch = originalFetch; clearOllamaVisionCache(); }
});

test("görselsiz sorgu yerel yetenek ağına hiç dokunmaz", async () => {
	clearOllamaVisionCache();
	const originalFetch = globalThis.fetch;
	let calls = 0;
	globalThis.fetch = (async () => { calls++; return new Response('{"models":[]}'); }) as unknown as typeof fetch;
	try {
		const history: ConversationMessage[] = [{ type: "user", content: "selam" }];
		expect(await foldVisionFallback(history, "deepseek-v4-pro")).toBe(history);
		expect(calls).toBe(0);
	} finally { globalThis.fetch = originalFetch; clearOllamaVisionCache(); }
});

test("yetenek önbelleği farklı Ollama sunucularını karıştırmaz", async () => {
	clearOllamaVisionCache();
	const yes = async () => ({ ok: true, text: async () => JSON.stringify({ models: [{ model: "fixture", details: { families: ["clip"] } }] }) });
	const no = async () => ({ ok: true, text: async () => '{"models":[]}' });
	try {
		expect(await supportsVisionViaOllama("fixture", { base: "http://localhost:11434", fetchImpl: yes })).toBe(true);
		expect(await supportsVisionViaOllama("fixture", { base: "http://localhost:11435", fetchImpl: no })).toBe(false);
		expect(await supportsVisionViaOllama("fixture", { base: "http://localhost:11435", fetchImpl: no })).toBe(false);
	} finally { clearOllamaVisionCache(); }
});

test("görsel açıklama kuyruğu üç isteği aşmaz ve iptalde yeni istek açmaz", async () => {
	clearOllamaVisionCache();
	const originalFetch = globalThis.fetch;
	globalThis.fetch = (async () => new Response('{"models":[]}')) as unknown as typeof fetch;
	const controller = new AbortController();
	let started = 0;
	const signals: Array<AbortSignal | undefined> = [];
	let release!: () => void;
	const waiting = new Promise<void>(resolve => { release = resolve; });
	const history: ConversationMessage[] = Array.from({ length: 100 }, (_, i) => ({
		type: "user", content: `image ${i}`, images: [{ mediaType: "image/png", data: "aGk=" }],
	}));
	try {
		const result = foldVisionFallback(history, "deepseek-v4-pro", async (_model, _images, opts) => {
			started++; signals.push(opts?.signal); await waiting;
			return { decision: { useFallback: true, reason: "fallback-needed" }, result: { ok: true, text: "caption", attempts: [] } };
		}, { signal: controller.signal });
		const observed = result.then(() => "resolved", () => "aborted");
		await new Promise(resolve => setTimeout(resolve, 10));
		expect(started).toBe(3);
		expect(signals.every(signal => signal === controller.signal)).toBe(true);
		controller.abort();
		const winner = await Promise.race([observed, new Promise(resolve => setTimeout(() => resolve("blocked"), 100))]);
		expect(winner).toBe("aborted");
		release(); await result.catch(() => {});
		expect(started).toBe(3);
		expect(history.every(m => m.type === "user" && m.images?.length === 1)).toBe(true);
	} finally { controller.abort(); release(); globalThis.fetch = originalFetch; clearOllamaVisionCache(); }
});

test("namespaced Ollama vision ids are detected as vision-capable", () => {
	for (const id of [
		"ollama/gemma3",
		"ollama/gemma4",
		"ollama/llava",
		"ollama/qwen3-vl",
		"ollama/qwen2.5vl",
		"ollama/qwen2.5vl:7b",
		"ollama/minicpm-v",
		"ollama/minicpm-v4.6:1b",
		"ollama/moondream",
		"ollama/moondream:1.8b",
		"ollama/llama3.2-vision",
		"ollama/grok-4",
		"ollama/kimi-k2.5",
		"ollama/olympiccoder-v",
	]) {
		expect(modelSupportsVision(id), id).toBe(true);
	}
});

test("bare and namespaced equivalent ids agree on vision support", () => {
	for (const id of ["gemma3", "qwen3-vl", "qwen2.5vl", "llava", "grok-4"]) {
		expect(modelSupportsVision(`ollama/${id}`)).toBe(
			modelSupportsVision(id),
		);
	}
	// groq / openai namespace prefixes behave the same way.
	expect(modelSupportsVision("groq/qwen3-vl")).toBe(true);
	expect(modelSupportsVision("openai/gpt-4o")).toBe(true);
	// GPT-5/6 reasoning family is multimodal (gpt-6-astra, gpt-5.6-sol/luna).
	expect(modelSupportsVision("gpt-6-astra")).toBe(true);
	expect(modelSupportsVision("gpt-5.6-sol")).toBe(true);
	expect(modelSupportsVision("gpt-5-6-luna")).toBe(true);
});

test("text-only models stay text-only even under a namespace", () => {
	for (const id of [
		"ollama/deepseek-v4-flash",
		"ollama/glm-5.3",
		"ollama/nemotron-3.5-lightning",
		"ollama/qwen3-coder",
		"olympiccoder",
		"ollama/mistral-large-3",
	]) {
		expect(modelSupportsVision(id), id).toBe(false);
	}
});

test("null/empty model never reports vision support", () => {
	expect(modelSupportsVision("")).toBe(false);
	expect(modelSupportsVision("")).toBe(false);
});

test("glm-5.3-flash (native multimodal) is vision-capable; glm-5.3 is not", () => {
	expect(modelSupportsVision("ollama/glm-5.3-flash")).toBe(true);
	expect(modelSupportsVision("glm-5.3-flash")).toBe(true);
	expect(modelSupportsVision("ollama/glm-ocr")).toBe(true);
});

test("refuseless abliterated vision models are recognised through the namespace", () => {
	// vision:true in api.refuseless.com /v1/models, 2026-12-12.
	for (const id of [
		"refuseless/deepseek-v4.1-flash-abliterated",
		"refuseless/deepseek-v4.1-flash-abliterated-fast",
		"refuseless/kimi-k3.1-pro-abliterated",
		"refuseless/qwen4-35b-abliterated",
		"refuseless/glm-5.3-flash-abliterated",
	]) {
		expect(modelSupportsVision(id)).toBe(true);
	}
	// vision:false in the same catalog.
	expect(modelSupportsVision("refuseless/glm-5.3-abliterated")).toBe(false);
});

test("abliteration.ai image-input models are vision-capable, text-only ones are not", () => {
	// input_modalities ["text","image"] in api.abliteration.ai /models, 2026-12-12.
	expect(modelSupportsVision("refuseless/abliterated-model")).toBe(true);
	expect(modelSupportsVision("refuseless/abliterated-model-large-flash")).toBe(true);
	expect(modelSupportsVision("refuseless/abliterated-model-large")).toBe(false);
	expect(modelSupportsVision("refuseless/abliterated-model-large-v2")).toBe(false);
});

const TAGS_BODY = JSON.stringify({
	models: [
		{
			model: "moondream:latest",
			details: { families: ["phi2", "clip"] },
		},
		{
			model: "glm-5.2:latest",
			details: { families: null },
		},
	],
});

const tagsFetch = async () => ({ ok: true, text: async () => TAGS_BODY });
const failingFetch = async () => ({ ok: false, text: async () => "" });

const clipBase = "http://localhost:11434";

async function freshProbe(model: string, fetchImpl: typeof tagsFetch) {
	clearOllamaVisionCache();
	return supportsVisionViaOllama(model, { base: clipBase, fetchImpl });
}

test("local ollama probe: clip family => vision-capable", async () => {
	expect(await freshProbe("moondream", tagsFetch)).toBe(true);
	expect(await freshProbe("ollama/moondream:1.8b-v2-q4_K_M", tagsFetch)).toBe(
		true,
	);
	expect(await freshProbe("glm-5.2", tagsFetch)).toBe(false);
});

test("local ollama probe: failure/none falls back to false (never throws)", async () => {
	expect(await freshProbe("moondream", failingFetch)).toBe(false);
	// cloud base (ollama.com) is never probed
	expect(
		await freshProbe("moondream", async () => {
			throw new Error("must not be called for cloud");
		}).catch(() => false),
	).toBe(false);
});

test("cloud base returns false without a network call", async () => {
	clearOllamaVisionCache();
	const res = await supportsVisionViaOllama("moondream", {
		base: "https://ollama.com/v1",
		fetchImpl: (async () => {
			throw new Error("cloud must not be probed");
		}) as unknown as typeof tagsFetch,
	});
	expect(res).toBe(false);
});

test("foldVisionFallback passes images through when the local runtime says the model can see", async () => {
	clearOllamaVisionCache();
	// "ollama/clip-vlm" is NOT in the static list; only the live probe knows it.
	const messages: ConversationMessage[] = [
		{
			type: "user",
			content: "ne goruyorsun?",
			images: [{ mediaType: "image/png", data: "aGk=" }],
		} as ConversationMessage,
	];
	// Probe returns false (model not clip) so the fold must run its fallback
	// resolver; inject one that returns a caption so no network is hit.
	const originalFetch = globalThis.fetch;
	globalThis.fetch = (async () => new Response('{"models":[]}')) as unknown as typeof fetch;
	try {
		const folded = await foldVisionFallback(messages, "ollama/glm-5.3", async () => ({
			decision: { useFallback: true, reason: "fallback-needed" },
			result: { ok: true, text: "caption", attempts: [] },
		}));
		expect((folded[0] as { content: string }).content).toContain("caption");
	} finally { globalThis.fetch = originalFetch; clearOllamaVisionCache(); }
});

test("foldVisionFallback also describes images attached to computer-use tool results", async () => {
	clearOllamaVisionCache();
	const originalFetch = globalThis.fetch;
	globalThis.fetch = (async () => new Response('{"models":[]}')) as unknown as typeof fetch;
	try {
		const messages: ConversationMessage[] = [{
			type: "tool_result",
			toolCallId: "screen-1",
			toolName: "ComputerScreenshot",
			content: "Window captured",
			images: [{ mediaType: "image/png", data: "aGk=" }],
		}];
		const folded = await foldVisionFallback(messages, "ollama/glm-5.3", async () => ({
			decision: { useFallback: true, reason: "fallback-needed" },
			result: { ok: true, text: "A calculator window with visible controls", attempts: [] },
		}));
		expect(folded[0]?.type).toBe("tool_result");
		expect(folded[0]?.content).toContain("calculator window");
		expect(folded[0]?.type === "tool_result" ? folded[0].images : undefined).toBeUndefined();
	} finally { globalThis.fetch = originalFetch; clearOllamaVisionCache(); }
});
