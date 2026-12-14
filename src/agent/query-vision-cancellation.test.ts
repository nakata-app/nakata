import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runQuery } from "./query.ts";
import { clearOllamaVisionCache } from "../provider/vision.ts";
import type { LLMProvider } from "../provider/provider.ts";

test("görsel hazırlığı sırasında iptal session dosyasına veya modele ulaşmaz", async () => {
	const dir = mkdtempSync(join(tmpdir(), "svelka-vision-cancel-"));
	const path = join(dir, "session.jsonl");
	const before = '{"type":"user","content":"önceki görev"}\n';
	writeFileSync(path, before);
	const controller = new AbortController();
	const originalFetch = globalThis.fetch;
	const originalBase = process.env.OLLAMA_BASE_URL;
	process.env.OLLAMA_BASE_URL = "http://localhost:11434";
	clearOllamaVisionCache();
	let modelCalls = 0;
	let probeCalls = 0;
	globalThis.fetch = (async () => {
		probeCalls++;
		controller.abort(new Error("görsel hazırlığı iptal"));
		return new Response('{"models":[]}');
	}) as unknown as typeof fetch;
	const provider: LLMProvider = {
		type: "openai", model: "fixture",
		async *complete() { modelCalls++; yield { type: "done", stopReason: "stop" }; },
		async completeSync() { throw new Error("unexpected summary request"); },
		async healthCheck() { return true; },
		async listModels() { return ["fixture"]; },
	};
	try {
		const stream = runQuery({ provider, model: "deepseek-v4-pro", systemPrompt: "fixture", maxTokens: 100,
			tools: [], executeTool: async () => ({ content: "unused" }), signal: controller.signal,
			messages: [{ type: "user", content: "görsele bak", images: [{ mediaType: "image/png", data: "aGk=" }] }],
			session: { handle: { id: "fixture", path }, cwd: dir },
		});
		await expect(stream.next()).rejects.toThrow("görsel hazırlığı iptal");
		expect(probeCalls).toBe(1);
		expect(modelCalls).toBe(0);
		expect(readFileSync(path, "utf8")).toBe(before);
		expect(readdirSync(dir)).toEqual(["session.jsonl"]);
	} finally {
		globalThis.fetch = originalFetch;
		if (originalBase === undefined) delete process.env.OLLAMA_BASE_URL;
		else process.env.OLLAMA_BASE_URL = originalBase;
		clearOllamaVisionCache(); rmSync(dir, { recursive: true, force: true });
	}
});
