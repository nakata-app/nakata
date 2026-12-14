import { describe, expect, test } from "bun:test";
import type { CompletionEvent, CompletionRequest } from "../types/core.ts";
import type { LLMProvider } from "../provider/provider.ts";
import { type EngineEvent, runAgent } from "./engine.ts";

async function run(turns: CompletionEvent[][]) {
	const requests: CompletionRequest[] = [];
	let executions = 0;
	const provider: LLMProvider = {
		type: "openai", model: "fixture",
		async *complete(request) {
			const index = requests.length;
			requests.push({ ...request, messages: [...request.messages] });
			yield* turns[Math.min(index, turns.length - 1)]!;
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["fixture"]; },
	};
	const events: EngineEvent[] = [];
	for await (const event of runAgent({
		provider, model: provider.model, systemPrompt: "", maxTokens: 256,
		tools: [], messages: [{ type: "user", content: "İşi tamamla." }],
		executeTool: async () => { executions++; return { content: "ok" }; },
		maxTurns: 8,
	})) events.push(event);
	return { events, requests, executions };
}

const reasoning: CompletionEvent[] = [
	{ type: "thinking", content: "private reasoning" },
	{ type: "done", stopReason: "stop" },
];
const answer: CompletionEvent[] = [
	{ type: "text", content: "Sonuç hazır." },
	{ type: "done", stopReason: "stop" },
];
const tool: CompletionEvent[] = [
	{ type: "tool_call", toolCall: { id: "read-1", name: "Read", input: {} } },
	{ type: "done", stopReason: "tool_calls" },
];

describe("eksik yanıt kurtarma", () => {
	test("araç öncesi reasoning-only duruşunda gerçek yanıtı yeniden ister", async () => {
		const result = await run([reasoning, answer]);
		expect(result.requests).toHaveLength(2);
		expect(result.events.some(e => e.type === "text" && e.content === "Sonuç hazır.")).toBe(true);
		expect(result.events.some(e => e.type === "error")).toBe(false);
		expect(result.requests[1]!.messages.at(-1)?.content).toContain("final answer channel");
		expect(result.requests[1]!.messages.some(m => m.type === "assistant" && !m.content && !m.toolCalls?.length)).toBe(false);
	});

	test("araçtan sonra kurtarma mevcut sonucu korur ve aracı tekrar çalıştırmaz", async () => {
		const result = await run([tool, reasoning, answer]);
		expect(result.executions).toBe(1);
		expect(result.requests[2]!.messages.filter(m => m.type === "tool_result")).toHaveLength(1);
		expect(result.requests[2]!.messages.at(-1)?.content).toContain("final answer channel");
		expect(result.events.filter(e => e.type === "text").map(e => e.content)).toEqual(["Sonuç hazır."]);
	});

	test("denemeler tükenince reasoning metnini ikinci kez yayınlamaz", async () => {
		const result = await run([tool, reasoning]);
		// 1 araç çağrısı + 2 heuristik nudge + 1 zorunlu araçsız geçiş
		// + 2 bounded provider resample + son başarısız boş yanıt = 7 istek.
		expect(result.requests).toHaveLength(7);
		expect(result.events.filter(e => e.type === "thinking")).toHaveLength(6);
		expect(result.events.filter(e => e.type === "text")).toHaveLength(0);
		expect(result.events.find(e => e.type === "error")?.outcome).toBe("INCONCLUSIVE");
		// Son deneme zorunlu araçsız geçişti: tools boşaltılmış, prompt enjekte edilmiş.
		const lastRequest = result.requests.at(-1)!;
		expect(lastRequest.tools).toEqual([]);
		expect(lastRequest.messages.at(-1)?.content).toContain("no tools are available");
	});

	test("araçsız boş yanıt kurtarması da sınırlıdır", async () => {
		const result = await run([reasoning]);
		// 2 heuristik nudge + 1 zorunlu araçsız geçiş + 2 bounded provider
		// resample + son boş yanıt = 6 istek; hâlâ sonsuz döngü yok.
		expect(result.requests).toHaveLength(6);
		expect(result.events.find(e => e.type === "error")?.outcome).toBe("INCONCLUSIVE");
		expect(result.events.some(e => e.type === "done")).toBe(false);
	});
});
