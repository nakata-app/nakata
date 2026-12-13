import { expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { runAgent } from "../agent/engine.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { CompletionEvent } from "../types/core.ts";
import { createStreamInput } from "./stream-input.ts";

test("stream input steers a running turn and keeps later turns in order", async () => {
	const input = new PassThrough();
	const channel = createStreamInput({ input, write: () => {} });
	input.write(`${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "first" }] } })}\n`);
	expect(await channel.nextMessage()).toBe("first");
	channel.setRunning(true);
	input.write(`${JSON.stringify({ type: "user", content: "second" })}\n`);
	expect(channel.steering.signal().aborted).toBe(true);
	expect(channel.drainPendingUserMessages()).toEqual(["second"]);
	channel.steering.acknowledge();
	expect(channel.steering.signal().aborted).toBe(false);
	channel.setRunning(false);
	input.write(`${JSON.stringify({ type: "user", content: "third" })}\n`);
	expect(await channel.nextMessage()).toBe("third");
	input.end();
	expect(await channel.nextMessage()).toBeNull();
});

test("messages buffered before a run remain separate turns", async () => {
	const input = new PassThrough();
	const channel = createStreamInput({ input, write: () => {} });
	input.write(`${JSON.stringify({ type: "user", content: "first" })}\n`);
	input.write(`${JSON.stringify({ type: "user", content: "second" })}\n`);
	expect(await channel.nextMessage()).toBe("first");
	channel.setRunning(true);
	expect(channel.drainPendingUserMessages()).toEqual([]);
	channel.setRunning(false);
	expect(await channel.nextMessage()).toBe("second");
	channel.close();
});

test("unsupported image blocks fail visibly instead of disappearing", async () => {
	const input = new PassThrough();
	const emitted: string[] = [];
	const channel = createStreamInput({ input, write: (line) => emitted.push(line) });
	input.write(`${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "image", source: "data" }] } })}\n`);
	expect(JSON.parse(emitted[0]!)).toMatchObject({ type: "input_error" });
	input.end();
	expect(await channel.nextMessage()).toBeNull();
});

test("malformed input reports an error without ending the channel", async () => {
	const input = new PassThrough();
	const emitted: string[] = [];
	const channel = createStreamInput({ input, write: (line) => emitted.push(line) });
	input.write("not json\n");
	input.write(`${JSON.stringify({ type: "user", content: "valid" })}\n`);
	expect(JSON.parse(emitted[0]!)).toMatchObject({ type: "input_error" });
	expect(await channel.nextMessage()).toBe("valid");
	channel.close();
});

test("AskUserQuestion and user messages share one stdin parser", async () => {
	const input = new PassThrough();
	const emitted: string[] = [];
	const channel = createStreamInput({ input, write: (line) => emitted.push(line), newId: () => "q1" });
	channel.setRunning(true);
	const answer = channel.askUser({ question: "Choose", options: [{ label: "yes" }] });
	input.write(`${JSON.stringify({ type: "user", content: "new direction" })}\n`);
	input.write(`${JSON.stringify({ type: "ask_answer", id: "q1", answers: ["yes"] })}\n`);
	expect(await answer).toEqual(["yes"]);
	expect(channel.drainPendingUserMessages()).toEqual(["new direction"]);
	expect(JSON.parse(emitted[0]!)).toMatchObject({ type: "ask_user", id: "q1" });
	channel.close();
});

test("closed input rejects pending questions and does not invent an answer", async () => {
	const input = new PassThrough();
	const channel = createStreamInput({ input, write: () => {} });
	const answer = channel.askUser({ question: "Choose", options: [{ label: "yes" }] });
	input.end();
	await expect(answer).rejects.toThrow("input channel closed");
});

test("long-lived input bounds pending messages and reports rejected input", () => {
	const input = new PassThrough();
	const emitted: string[] = [];
	const channel = createStreamInput({ input, write: (line) => emitted.push(line) });
	channel.setRunning(true);
	for (let i = 0; i < 33; i++) input.write(`${JSON.stringify({ type: "user", content: `message ${i}` })}\n`);
	expect(channel.drainPendingUserMessages()).toHaveLength(32);
	expect(JSON.parse(emitted[0]!)).toMatchObject({ type: "input_error" });
	channel.close();
});

test("stdin user line reaches the running engine before its first provider call ends", async () => {
	const input = new PassThrough();
	const channel = createStreamInput({ input, write: () => {} });
	const seen: string[] = [];
	let calls = 0;
	const provider: LLMProvider = {
		type: "openai" as never,
		model: "mock",
		async *complete(request): AsyncGenerator<CompletionEvent> {
			seen.push(String(request.messages.at(-1)?.content ?? ""));
			if (calls++ === 0) {
				yield { type: "thinking", content: "working" };
				await new Promise<void>((resolve) => {
					if (request.signal?.aborted) return resolve();
					request.signal?.addEventListener("abort", () => resolve(), { once: true });
				});
				return;
			}
			yield { type: "text", content: "handled" };
			yield { type: "done", stopReason: "stop" };
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["mock"]; },
	};
	channel.setRunning(true);
	const events = runAgent({ provider, systemPrompt: "", model: "mock", maxTokens: 128,
		tools: [], executeTool: async () => ({ content: "ok" }),
		messages: [{ type: "user", content: "initial" }], maxTurns: 3,
		drainPendingUserMessages: channel.drainPendingUserMessages, steering: channel.steering });
	let event = await events.next();
	while (!event.done && event.value?.type !== "thinking") event = await events.next();
	input.write(`${JSON.stringify({ type: "user", content: "steer now" })}\n`);
	const rest = [];
	for await (const next of events) rest.push(next);
	expect(seen).toEqual(["initial", "steer now"]);
	expect(rest.some((next) => next.type === "steered" && next.content === "steer now")).toBe(true);
	channel.close();
});

test("an idle reader takes a large first message; only queued messages are capped", async () => {
	const input = new PassThrough();
	const errors: string[] = [];
	const channel = createStreamInput({ input, write: (line) => errors.push(line) });
	const big = "x".repeat(100_000);
	const first = channel.nextMessage();
	input.write(`${JSON.stringify({ type: "user", content: big })}\n`);
	expect(await first).toBe(big);
	channel.setRunning(true);
	input.write(`${JSON.stringify({ type: "user", content: big })}\n`);
	await new Promise((resolve) => setTimeout(resolve, 10));
	expect(errors.map((line) => JSON.parse(line).error)).toEqual(["user message queue is full"]);
	channel.close();
});

test("background_tool detaches a live call and reports an unknown one", async () => {
	const input = new PassThrough();
	const lines: string[] = [];
	const asked: string[] = [];
	const channel = createStreamInput({
		input,
		write: (line) => lines.push(line),
		background: (id) => {
			asked.push(id);
			return id === "live-1";
		},
	});
	input.write(`${JSON.stringify({ type: "background_tool", id: "live-1" })}\n`);
	input.write(`${JSON.stringify({ type: "background_tool", id: "gone-2" })}\n`);
	await new Promise((r) => setTimeout(r, 10));
	expect(asked).toEqual(["live-1", "gone-2"]);
	expect(lines.map((l) => JSON.parse(l))).toEqual([
		{ type: "input_error", error: "tool gone-2 is not running or cannot run in the background" },
	]);
	channel.close();
});
