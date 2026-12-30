import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { ConversationMessage } from "../types/core.ts";
import { toOpenAIMessages } from "../provider/openai-wire.ts";
import { estimateTokens } from "./compaction-trim.ts";
import { runAgent } from "./engine.ts";
import { projectRepeatedReads } from "./read-context.ts";

const text = readFileSync(import.meta.dir + "/query-routing.ts", "utf8");
function read(id: string, content = text, offset = 1): ConversationMessage[] {
	return [
		{ type: "assistant", content: "", toolCalls: [{ id, name: "Read", input: { file_path: "query-routing.ts", offset } }] },
		{ type: "tool_result", toolName: "Read", toolCallId: id, content },
	];
}

test("only exact repeated text is referenced and previous wire prefix stays stable", () => {
	const initial = [...read("a"), ...read("b")];
	const before = projectRepeatedReads(initial);
	expect(before[3].content).toContain("earlier Read a ");
	const after = projectRepeatedReads([...initial, ...read("c")]);
	expect(after.slice(0, 4)).toEqual(before);
	expect(after[5].content).toContain("earlier Read a ");
	expect(initial[3].content).toBe(text);
	expect(projectRepeatedReads(initial.slice(2))[1].content).toBe(text);
});

test("changed content, ranges, truncated output, images and errors remain intact", () => {
	for (const second of [read("b", text + "new"), read("b", text, 10)]) {
		const input = [...read("a"), ...second];
		expect(projectRepeatedReads(input)).toBe(input);
	}
	for (const extra of [{ isError: true }, { images: [{ data: "x", mediaType: "image/png" }] }]) {
		const input = [...read("a"), ...read("b")];
		Object.assign(input[3], extra);
		expect(projectRepeatedReads(input)).toBe(input);
	}
	const trimmed = text + "…[truncated 123 chars]…";
	const input = [...read("a", trimmed), ...read("b", trimmed)];
	expect(projectRepeatedReads(input)).toBe(input);
});

test("engine retains original history while reducing serialized provider messages", async () => {
	const messages: ConversationMessage[] = [
		{ type: "user", content: "Review this file" }, ...read("one"), ...read("two"), ...read("three"),
	];
	const previous = process.env.NAKATA_DEDUP_READS;
	const sizes: number[] = [];
	try {
		for (const mode of ["0", "1"]) {
			process.env.NAKATA_DEDUP_READS = mode;
			let done = false;
			for await (const event of runAgent({
				model: "gpt-5", systemPrompt: "test", messages: structuredClone(messages),
				maxTokens: 512, tools: [], executeTool: async () => ({ content: "" }),
				provider: {
					type: "openai", model: "gpt-5",
					async *complete(req) {
						sizes.push(Buffer.byteLength(JSON.stringify(toOpenAIMessages(req.messages, req.model))));
						console.log("dedup", mode, "wire bytes", sizes.at(-1), "estimated tokens", estimateTokens(req.messages));
						yield { type: "text", content: "Reviewed." };
						yield { type: "done", stopReason: "stop" };
					},
					async completeSync() { return ""; },
					async healthCheck() { return true; },
					async listModels() { return []; },
				},
			})) {
				if (event.type === "error") throw Error(event.error);
				if (event.type === "done") {
					expect(event.messages?.filter(m => m.type === "tool_result").map(m => m.content)).toEqual([text, text, text]);
					done = true;
				}
			}
			expect(done).toBe(true);
		}
		expect(sizes).toHaveLength(2);
		expect(sizes[1]).toBeLessThan(sizes[0] * 0.5);
	} finally {
		if (previous === undefined) delete process.env.NAKATA_DEDUP_READS;
		else process.env.NAKATA_DEDUP_READS = previous;
	}
});

test("budget eviction never leaves a reference to an evicted Read", async () => {
	const messages: ConversationMessage[] = [
		{ type: "user", content: "Review" }, ...read("first"),
		...read("other", "b".repeat(6000), 30), ...read("last"),
	];
	let sent: ConversationMessage[] = [];
	for await (const event of runAgent({
		model: "gpt-5", systemPrompt: "test", messages, maxContextTokens: 4100,
		maxTokens: 512, tools: [], executeTool: async () => ({ content: "" }),
		provider: {
			type: "openai", model: "gpt-5",
			async *complete(req) {
				sent = req.messages;
				yield { type: "text", content: "Reviewed." };
				yield { type: "done", stopReason: "stop" };
			},
			async completeSync() { return ""; },
			async healthCheck() { return true; },
			async listModels() { return []; },
		},
	})) {
		if (event.type === "error") throw Error(event.error);
	}
	expect(sent.some(m => m.type === "tool_result" && m.toolCallId === "first")).toBe(false);
	expect(sent.find(m => m.type === "tool_result" && m.toolCallId === "last")?.content).toBe(text);
});

test("Read canonicalizes equivalent line starts and argument order only for identical results", () => {
	const pair = (id: string, input: Record<string, unknown>, body = text) => {
		const group = read(id, body);
		const assistant = group[0]!;
		if (assistant.type === "assistant") assistant.toolCalls![0]!.input = input;
		return group;
	};
	const file_path = "query-routing.ts";
	const history = [
		...pair("a", { file_path, limit: 500 }),
		...pair("b", { limit: 500, file_path, offset: 0 }),
		...pair("c", { offset: 1, limit: 500, file_path }),
	];
	const original = structuredClone(history);
	const projected = projectRepeatedReads(history);
	expect(projected[3]!.content).toContain("earlier Read a ");
	expect(projected[5]!.content).toContain("earlier Read a ");
	expect(history).toEqual(original);
	for (const next of [
		pair("d", { limit: 501, file_path }),
		pair("e", { limit: 500, file_path, offset: 2 }),
		pair("f", { file_path, limit: 500 }, text + "changed"),
		pair("g", { file_path, limit: 500, extra: true }),
	]) {
		expect(projectRepeatedReads([...history, ...next]).at(-1)?.content).toBe(next[1]!.content);
	}
});
