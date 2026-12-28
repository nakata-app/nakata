import { describe, expect, test } from "bun:test";
import {
	geminiToOpenAI,
	openAIBody,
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
});
