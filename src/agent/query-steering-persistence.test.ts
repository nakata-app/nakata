import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runQuery } from "./query.ts";
import { userRequestText } from "./user-request.ts";
import { createSession, readSession } from "../session/store.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { CompletionEvent, ConversationMessage } from "../types/core.ts";
import { createStreamInput } from "../cli/stream-input.ts";
import { PassThrough } from "node:stream";

test("a mid-run stdin instruction survives session reload and reaches the next turn", async () => {
	const home = mkdtempSync(join(tmpdir(), "query-steer-home-"));
	const cwd = mkdtempSync(join(tmpdir(), "query-steer-cwd-"));
	try {
		const handle = createSession(cwd, home);
		const input = new PassThrough();
		const channel = createStreamInput({ input, write: () => {} });
		const requests: ConversationMessage[][] = [];
		let calls = 0;
		const provider: LLMProvider = {
			type: "openai" as never,
			model: "mock",
			async *complete(request): AsyncGenerator<CompletionEvent> {
				requests.push(structuredClone(request.messages));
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
		const options = {
			provider, model: "mock", systemPrompt: "sys", maxTokens: 128,
			tools: [], executeTool: async () => ({ content: "ok" }),
			session: { handle, cwd }, evolution: { enabled: false as const, home },
		};
		channel.setRunning(true);
		const run = runQuery({ ...options, messages: [{ type: "user", content: "initial" }],
			maxTurns: 3, drainPendingUserMessages: channel.drainPendingUserMessages,
			steering: channel.steering });
		let event = await run.next();
		while (!event.done && event.value?.type !== "thinking") event = await run.next();
		input.write(`${JSON.stringify({ type: "user", content: "change direction" })}\n`);
		for await (const _event of run) { /* drain */ }
		channel.close();

		const persisted = readSession(handle.id, cwd, home);
		expect(persisted.filter((message) => message.type === "user").map((message) => userRequestText(message.content)))
			.toEqual(["initial", "change direction"]);
		for await (const _event of runQuery({ ...options,
			messages: [...persisted, { type: "user", content: "follow up" }] })) { /* drain */ }
		expect(requests.at(-1)?.some((message) => message.type === "user" && message.content === "change direction")).toBe(true);
	} finally {
		rmSync(home, { recursive: true, force: true });
		rmSync(cwd, { recursive: true, force: true });
	}
});
