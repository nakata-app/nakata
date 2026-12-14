#!/usr/bin/env bun

import { runQuery } from "../src/agent/query.ts";
import { OpenAIProvider } from "../src/provider/openai.ts";

const port = Number(process.env.MOCK_PORT ?? 19447);
const durationMs = Number(process.env.LEAK_MS ?? 10_000);
const provider = new OpenAIProvider({
	type: "custom",
	apiKey: "sk-mock",
	baseUrl: `http://127.0.0.1:${port}/v1`,
	model: "mock-model",
});
const abort = new AbortController();
const started = Date.now();
let events = 0;
let chars = 0;
const sampler = setInterval(() => {
	const memory = process.memoryUsage();
	console.error(
		`t=${Date.now() - started} rss=${Math.round(memory.rss / 1048576)} heap=${Math.round(memory.heapUsed / 1048576)} events=${events} chars=${chars}`,
	);
}, 200);
const stop = setTimeout(() => abort.abort(), durationMs);

for await (const event of runQuery({
	provider,
	model: "mock-model",
	systemPrompt: "Answer the user.",
	messages: [{ type: "user", content: "stream" }],
	tools: [],
	executeTool: async () => ({ content: "unused" }),
	maxTokens: 4096,
	signal: abort.signal,
	evolution: { enabled: process.env.EVOLUTION !== "0", cwd: process.cwd() },
})) {
	events++;
	chars += event.content?.length ?? 0;
}

clearTimeout(stop);
clearInterval(sampler);
const memory = process.memoryUsage();
console.error(
	`done rss=${Math.round(memory.rss / 1048576)} heap=${Math.round(memory.heapUsed / 1048576)} events=${events} chars=${chars}`,
);
