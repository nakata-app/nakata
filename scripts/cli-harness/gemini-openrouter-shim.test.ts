import { describe, expect, test } from "bun:test";
import {
	createGeminiShimHandler,
	geminiToOpenAI,
	openAIBody,
	openAIMessageToGeminiParts,
	openAIToGemini,
} from "./gemini-openrouter-shim.ts";

describe("gemini-openrouter shim", () => {
	test("maps parametersJsonSchema tool declarations and function history", () => {
		const { messages, tools } = geminiToOpenAI({
			systemInstruction: { parts: [{ text: "sys" }] },
			contents: [
				{ role: "user", parts: [{ text: "Fix README" }] },
				{
					role: "model",
					parts: [{ functionCall: { name: "read_file", args: { file_path: "README.md" } } }],
				},
				{
					role: "user",
					parts: [{ functionResponse: { name: "read_file", response: { output: "# nakata" } } }],
				},
			],
			tools: [
				{
					functionDeclarations: [
						{
							name: "read_file",
							description: "Read a file",
							parametersJsonSchema: {
								type: "object",
								properties: { file_path: { type: "string" } },
								required: ["file_path"],
								propertyOrdering: ["file_path"],
							},
						},
					],
				},
			],
		});
		expect(messages[0]).toEqual({ role: "system", content: "sys" });
		expect(messages[2]?.role).toBe("assistant");
		const call = messages[2]?.role === "assistant" ? messages[2].tool_calls?.[0] : undefined;
		if (!call) throw new Error("expected assistant tool call");
		expect(call.function.name).toBe("read_file");
		expect(JSON.parse(call.function.arguments)).toEqual({ file_path: "README.md" });
		expect(messages[3]?.role).toBe("tool");
		if (messages[3]?.role === "tool") expect(messages[3].tool_call_id).toBe(call.id);
		expect(tools[0]?.function.parameters).toEqual({
			type: "object",
			properties: { file_path: { type: "string" } },
			required: ["file_path"],
		});
	});

	test("builds a streaming chat-completions body and translates a response", () => {
		const body = openAIBody(
			{
				contents: [{ role: "user", parts: [{ text: "hi" }] }],
				generationConfig: { temperature: 0, maxOutputTokens: 128 },
			},
			"deepseek/deepseek-v4.1-flash-1214",
			true,
		);
		expect(body.model).toBe("deepseek/deepseek-v4.1-flash-1214");
		expect(body.stream).toBe(true);
		expect(body.max_tokens).toBe(128);
		const gemini = openAIToGemini({
			choices: [
				{
					message: {
						content: null,
						tool_calls: [{ id: "c1", function: { name: "read_file", arguments: '{"file_path":"a.cjs"}' } }],
					},
					finish_reason: "tool_calls",
				},
			],
			usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
		});
		const candidate = (gemini.candidates as Array<{ content: { parts: unknown[] }; finishReason: string }>)[0]!;
		expect(candidate.finishReason).toBe("STOP");
		expect(candidate.content.parts).toEqual([
			{ functionCall: { name: "read_file", args: { file_path: "a.cjs" } } },
		]);
		expect(gemini.usageMetadata).toEqual({
			promptTokenCount: 10,
			candidatesTokenCount: 4,
			totalTokenCount: 14,
		});
	});

	test("strips thought parts, handles unmatched functionResponse, and normalizes malformed tool JSON", () => {
		const { messages } = geminiToOpenAI({
			contents: [
				{
					role: "model",
					parts: [
						{ thought: true, text: "hidden internal reasoning" },
						{ text: "visible reply" },
					],
				},
				{
					role: "user",
					parts: [
						{ functionResponse: { name: "orphan_tool", response: { ok: false } } },
						{ text: "next turn" },
					],
				},
			],
		});
		expect(messages).toEqual([
			{ role: "assistant", content: "visible reply" },
			{ role: "tool", tool_call_id: "call_unknown_1", content: '{"ok":false}' },
			{ role: "user", content: "next turn" },
		]);

		expect(openAIMessageToGeminiParts(null, undefined)).toEqual([{ text: "" }]);
		expect(
			openAIMessageToGeminiParts("", [
				{ id: "c1", function: { name: "bad_obj", arguments: "{not-json" } },
				{ id: "c2", function: { name: "arr_args", arguments: "[1,2]" } },
			]),
		).toEqual([
			{ functionCall: { name: "bad_obj", args: {} } },
			{ functionCall: { name: "arr_args", args: {} } },
		]);

		const truncated = openAIToGemini({
			choices: [{ message: { content: "cut" }, finish_reason: "length" }],
		});
		const blocked = openAIToGemini({
			choices: [{ message: { content: "nope" }, finish_reason: "content_filter" }],
		});
		expect((truncated.candidates as Array<{ finishReason: string }>)[0]?.finishReason).toBe("MAX_TOKENS");
		expect((blocked.candidates as Array<{ finishReason: string }>)[0]?.finishReason).toBe("SAFETY");
	});

	test("handler validates methods, countTokens, upstream HTTP errors, and SSE tool-call chunks", async () => {
		let seenPath = "";
		let seenModel = "";
		const encoder = new TextEncoder();

		const handler = createGeminiShimHandler({
			apiKey: "test-key",
			baseUrl: "https://mock.openrouter.local/api/v1",
			onRequest: (info) => {
				seenPath = info.path;
				seenModel = info.model;
			},
			fetchImpl: (async (input: string | URL | Request) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				expect(url).toBe("https://mock.openrouter.local/api/v1/chat/completions");
				if (seenPath.includes("rate-limit")) {
					return new Response("too many requests", { status: 429, statusText: "Too Many Requests" });
				}
				if (seenPath.includes("stream-fail")) {
					const broken = new ReadableStream<Uint8Array>({
						pull() {
							throw new Error("socket reset");
						},
					});
					return new Response(broken, { status: 200 });
				}
				const sse = [
					'data: {"choices":[{"delta":{"content":"Working"}}]}\n\n',
					'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"run","arguments":"{\\"cmd\\":"}}]}}]}\n\n',
					'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"ls\\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":5,"completion_tokens":3,"total_tokens":8}}\n\n',
					"data: [DONE]\n\n",
				].join("");
				return new Response(encoder.encode(sse), { status: 200 });
			}) as typeof fetch,
		});

		const methodRes = await handler(new Request("http://127.0.0.1/v1/models/x:generateContent", { method: "GET" }));
		expect(methodRes.status).toBe(405);

		const countRes = await handler(
			new Request("http://127.0.0.1/v1/models/m:countTokens", { method: "POST", body: "not-json" }),
		);
		expect(countRes.status).toBe(200);
		expect(((await countRes.json()) as { totalTokens: number }).totalTokens).toBeGreaterThanOrEqual(1);

		const errRes = await handler(
			new Request("http://127.0.0.1/v1beta/publishers/deepseek/models/rate-limit:generateContent", {
				method: "POST",
				body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
			}),
		);
		expect(errRes.status).toBe(429);
		expect(seenModel).toBe("deepseek/rate-limit");
		const errJson = (await errRes.json()) as { error: { code: number; message: string } };
		expect(errJson.error.code).toBe(429);
		expect(errJson.error.message).toContain("too many requests");

		const streamRes = await handler(
			new Request("http://127.0.0.1/v1beta/publishers/deepseek/models/deepseek-v4:streamGenerateContent?alt=sse", {
				method: "POST",
				body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "list" }] }] }),
			}),
		);
		expect(streamRes.status).toBe(200);
		const sseText = await streamRes.text();
		const events = sseText
			.split("\r\n\r\n")
			.filter((b) => b.startsWith("data: "))
			.map((b) => JSON.parse(b.slice(6)) as { candidates?: Array<{ content: { parts: unknown[] }; finishReason: string }>; usageMetadata?: { totalTokenCount: number } });
		expect(events.length).toBe(2);
		expect(events[0]?.candidates?.[0]?.content.parts).toEqual([{ text: "Working" }]);
		expect(events[1]?.candidates?.[0]?.content.parts).toEqual([
			{ functionCall: { name: "run", args: { cmd: "ls" } } },
		]);
		expect(events[1]?.usageMetadata?.totalTokenCount).toBe(8);

		const failStreamRes = await handler(
			new Request("http://127.0.0.1/v1/models/stream-fail:streamGenerateContent?alt=sse", {
				method: "POST",
				body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "boom" }] }] }),
			}),
		);
		const failText = await failStreamRes.text();
		expect(failText).toContain('"code":502');
		expect(failText).toContain("socket reset");
	});
});
