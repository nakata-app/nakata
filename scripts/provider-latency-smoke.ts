import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenAIProvider } from "../src/provider/openai.ts";
import { AnthropicProvider } from "../src/provider/anthropic.ts";
import type { CompletionRequest } from "../src/types/core.ts";

// Run the real ledger writer in a disposable home. No remote calls.
if (import.meta.main) {
	const home = mkdtempSync(join(tmpdir(), "nakata-latency-"));
	try {
		const result = Bun.spawnSync([process.execPath, "-e", `import { run } from ${JSON.stringify(import.meta.path)}; await run()`], {
			env: { ...process.env, HOME: home, NODE_ENV: "development" },
		});
		assert.equal(result.exitCode, 0, result.stderr.toString());
		console.log("Provider latency smoke passed");
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}

export async function run() {
	const config = { model: "test-model", apiKey: "fake", baseUrl: "https://example.invalid" };
	const openai = new OpenAIProvider({ ...config, type: "openai" });
	const anthropic = new AnthropicProvider({ ...config, type: "anthropic" });
	const request: CompletionRequest = {
		model: config.model, systemPrompt: "secret-test", messages: [{ type: "user", content: "secret-test" }],
		tools: [], maxTokens: 64,
	};
	const stream = (...events: object[]) => new Response(
		events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""),
		{ headers: { "content-type": "text/event-stream" } },
	);
	let mode = "normal";
	globalThis.fetch = (async (url: unknown) => {
		if (mode === "error") return new Response("denied", { status: 400 });
		if (mode === "empty") return stream({ type: "message_stop" });
		if (String(url).includes("/messages")) return stream(
			{ type: "message_start", message: { usage: { input_tokens: 2 } } },
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } },
			{ type: "message_stop" },
		);
		return stream({ choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }] });
	}) as typeof fetch;
	const first = anthropic.complete(request);
	assert.equal((await first.next()).value?.type, "text");
	assert.equal(await openai.completeSync(request), "hi");
	assert.equal((await first.next()).value?.type, "done");
	await first.return(undefined);
	const early = anthropic.complete(request);
	await early.next();
	await early.return(undefined);
	mode = "empty";
	for await (const event of anthropic.complete(request)) assert.equal(event.type, "done");
	mode = "error";
	for await (const event of openai.complete(request)) assert.equal(event.type, "error");
	const raw = readFileSync(join(process.env.HOME!, ".svelka/cache-telemetry.jsonl"), "utf8");
	assert(!raw.includes("secret-test"));
	const rows = raw.trim().split("\n").map(l => JSON.parse(l));
	const prompts = rows.filter(r => r.phase === "prompt");
	const times = rows.filter(r => r.phase === "latency");
	assert.equal(prompts.length, 5);
	assert.equal(times.length, 5);
	assert.equal(new Set(prompts.map(r => r.requestId)).size, 5);
	assert.deepEqual(times.map(r => r.status), ["ok", "ok", "cancelled", "ok", "error"]);
	assert.deepEqual(times.map(r => r.ttftMs === null), [false, false, false, true, true]);
	assert.equal(times[0].requestId, prompts[1].requestId);
	assert.equal(times[1].requestId, prompts[0].requestId);
	assert.equal(rows.find(r => r.phase === "usage")?.requestId, prompts[0].requestId);
	for (const p of prompts) {
		assert(p.requestId);
		const matches = times.filter(r => r.requestId === p.requestId);
		assert.equal(matches.length, 1);
		assert(matches[0].totalMs >= (matches[0].ttftMs ?? 0));
	}
}
