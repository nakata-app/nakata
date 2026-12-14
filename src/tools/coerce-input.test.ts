import { afterEach, describe, expect, test } from "bun:test";
import { coerceToolInputBySchema } from "./coerce-input.ts";
import { askUserQuestionTool } from "./ask-user-question.ts";
import { ToolRegistry, makeExecuteTool } from "./registry.ts";
import type { ToolContext } from "./types.ts";
import { OpenAIProvider } from "../provider/openai.ts";
import type { CompletionEvent } from "../types/core.ts";

const originalFetch = globalThis.fetch;
afterEach(() => {
	(globalThis as any).fetch = originalFetch;
});

function makeCtx(askUser?: (q: any) => Promise<string[]>): ToolContext {
	return {
		cwd: process.cwd(),
		env: {},
		readFileState: new Map(),
		...(askUser ? { askUser } : {}),
	} as unknown as ToolContext;
}

describe("coerceToolInputBySchema", () => {
	test("coerces JSON-stringified AskUserQuestion questions array (real 2026-12-06 audit repro)", () => {
		const rawQuestions = JSON.stringify([
			{
				question: "Quantum'da uzun süreli koşacak görev hangisi olsun?",
				header: "Görev",
				multiSelect: false,
				options: [
					{ label: "Aer'de QEC gürültü taraması", description: "Lokal, kotasız" },
					{ label: "IBM hesabı + 180 dk kotası avı", description: "Gerçek QPU" },
				],
			},
		]);
		const coerced = coerceToolInputBySchema(askUserQuestionTool.inputSchema, {
			questions: rawQuestions,
		});
		expect(Array.isArray(coerced.questions)).toBe(true);
		expect((coerced.questions as any[])[0].header).toBe("Görev");
		expect((coerced.questions as any[])[0].options).toHaveLength(2);
	});

	test("recursively coerces nested stringified options array and stringified boolean", () => {
		const nested = JSON.stringify([
			{
				question: "Pick modes",
				multiSelect: "true",
				options: JSON.stringify([
					{ label: "Fast", description: "Quick pass" },
					{ label: "Deep", description: "Full pass" },
				]),
			},
		]);
		const coerced = coerceToolInputBySchema(askUserQuestionTool.inputSchema, {
			questions: nested,
		});
		const q0 = (coerced.questions as any[])[0];
		expect(q0.multiSelect).toBe(true);
		expect(Array.isArray(q0.options)).toBe(true);
		expect(q0.options[1].label).toBe("Deep");
	});

	test("never coerces fields whose schema type is string", () => {
		const schema = {
			type: "object",
			properties: {
				content: { type: "string" },
				count: { type: "integer" },
				ratio: { type: "number" },
				flag: { type: "boolean" },
			},
		};
		const coerced = coerceToolInputBySchema(schema, {
			content: '[{"keep":"as-string"}]',
			count: "42",
			ratio: "3.5",
			flag: "false",
		});
		expect(coerced.content).toBe('[{"keep":"as-string"}]');
		expect(coerced.count).toBe(42);
		expect(coerced.ratio).toBe(3.5);
		expect(coerced.flag).toBe(false);
	});

	test("leaves invalid JSON or mismatched JSON types uncoerced so validation catches them", () => {
		const badJson = coerceToolInputBySchema(askUserQuestionTool.inputSchema, {
			questions: "[broken",
		});
		expect(badJson.questions).toBe("[broken");

		const wrongType = coerceToolInputBySchema(askUserQuestionTool.inputSchema, {
			questions: '{"not":"an-array"}',
		});
		expect(wrongType.questions).toBe('{"not":"an-array"}');
	});
});

describe("AskUserQuestion + ToolRegistry + OpenAIProvider end-to-end coercion", () => {
	test("AskUserQuestion executes cleanly when questions arrives as a JSON string", async () => {
		const seen: any[] = [];
		const ctx = makeCtx(async (q) => {
			seen.push(q);
			return [q.options[1].label];
		});
		const result = await askUserQuestionTool.execute(
			{
				questions: JSON.stringify([
					{
						question: "Which backend?",
						header: "Backend",
						multiSelect: false,
						options: [{ label: "Local" }, { label: "Cloud" }],
					},
				]),
			},
			ctx,
		);
		expect(result.isError).not.toBe(true);
		expect(seen).toHaveLength(1);
		expect(result.content).toContain("Q: Which backend?");
		expect(result.content).toContain("A: Cloud");
	});

	test("ToolRegistry makeExecuteTool coerces stringified arrays before executing any tool", async () => {
		const registry = new ToolRegistry();
		registry.register(askUserQuestionTool);
		const exec = makeExecuteTool(
			registry,
			makeCtx(async (q) => [q.options[0].label]),
		);
		const res = await exec({
			id: "call-1",
			name: "AskUserQuestion",
			input: {
				questions: JSON.stringify([
					{ question: "Proceed?", options: [{ label: "Yes" }, { label: "No" }] },
				]),
			},
		});
		expect(res.isError).not.toBe(true);
		expect(res.content).toContain("A: Yes");
	});

	test("OpenAIProvider coerces stringified AskUserQuestion args from native SSE tool_calls", async () => {
		const stringifiedQuestions = JSON.stringify([
			{ question: "Choose one", options: [{ label: "A" }, { label: "B" }] },
		]);
		const wireArgs = JSON.stringify({ questions: stringifiedQuestions });
		const sseBody =
			`data: ${JSON.stringify({
				choices: [
					{
						delta: {
							tool_calls: [
								{ index: 0, id: "tc_1", type: "function", function: { name: "AskUserQuestion", arguments: wireArgs } },
							],
						},
						finish_reason: null,
					},
				],
			})}\n\n` +
			`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}\n\n` +
			`data: [DONE]\n\n`;

		(globalThis as any).fetch = async () =>
			new Response(sseBody, { status: 200, headers: { "content-type": "text/event-stream" } });

		const provider = new OpenAIProvider({
			type: "ollama",
			model: "ollama/glm-5.3-flash",
			apiKey: "test",
			baseUrl: "http://mock-openai/v1",
		} as any);

		const events: CompletionEvent[] = [];
		for await (const ev of provider.complete({
			model: "ollama/glm-5.3-flash",
			systemPrompt: "test",
			messages: [{ type: "user", content: "ask me" }],
			tools: [
				{
					name: askUserQuestionTool.name,
					description: askUserQuestionTool.description,
					parametersJsonSchema: askUserQuestionTool.inputSchema,
				},
			],
			toolChoice: "auto",
			maxTokens: 256,
		} as any)) {
			events.push(ev);
		}

		const tc = events.find((e) => e.type === "tool_call");
		expect(tc).toBeDefined();
		expect(tc?.type === "tool_call" && Array.isArray(tc.toolCall?.input.questions)).toBe(true);
	});

	test("OpenAIProvider coerces stringified AskUserQuestion args from textual <invoke> markup", async () => {
		const markup =
			`<invoke name="AskUserQuestion">\n` +
			`<parameter name="questions">[{"question":"Pick?","options":[{"label":"One"},{"label":"Two"}]}]</parameter>\n` +
			`</invoke>`;
		const sseBody =
			`data: ${JSON.stringify({ choices: [{ delta: { content: markup }, finish_reason: null }] })}\n\n` +
			`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n` +
			`data: [DONE]\n\n`;

		(globalThis as any).fetch = async () =>
			new Response(sseBody, { status: 200, headers: { "content-type": "text/event-stream" } });

		const provider = new OpenAIProvider({
			type: "ollama",
			model: "ollama/glm-5.3-flash",
			apiKey: "test",
			baseUrl: "http://mock-openai/v1",
		} as any);

		const events: CompletionEvent[] = [];
		for await (const ev of provider.complete({
			model: "ollama/glm-5.3-flash",
			systemPrompt: "test",
			messages: [{ type: "user", content: "ask me" }],
			tools: [
				{
					name: askUserQuestionTool.name,
					description: askUserQuestionTool.description,
					parametersJsonSchema: askUserQuestionTool.inputSchema,
				},
			],
			toolChoice: "auto",
			maxTokens: 256,
		} as any)) {
			events.push(ev);
		}

		const tc = events.find((e) => e.type === "tool_call");
		expect(tc).toBeDefined();
		expect(tc?.type === "tool_call" && Array.isArray(tc.toolCall?.input.questions)).toBe(true);
	});
});
