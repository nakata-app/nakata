import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runQuery } from "./query.ts";
import { userRequestText } from "./user-request.ts";
import { persistedToDisplay } from "../tui2/shared/reducer.ts";
import { createSession, readSessionWindowAsync } from "../session/store.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { CompletionEvent, ConversationMessage } from "../types/core.ts";

test("multi-turn sessions preserve 100% byte-identical KV cache prefix across turns", async () => {
	const home = mkdtempSync(join(tmpdir(), "query-cache-home-"));
	const cwd = mkdtempSync(join(tmpdir(), "query-cache-cwd-"));
	try {
		const handle = createSession(cwd, home);
		const requests: ConversationMessage[][] = [];
		const provider: LLMProvider = {
			type: "openai" as never,
			model: "mock",
			async *complete(request): AsyncGenerator<CompletionEvent> {
				requests.push(structuredClone(request.messages));
				yield { type: "text", content: `Answer to: ${userRequestText(request.messages[request.messages.length - 1]?.content ?? "")}` };
				yield { type: "done", stopReason: "stop" };
			},
			async completeSync() { return ""; },
			async healthCheck() { return true; },
			async listModels() { return ["mock"]; },
		};

		const options = {
			provider,
			model: "mock",
			systemPrompt: "You are a helpful assistant.",
			maxTokens: 128,
			tools: [],
			executeTool: async () => ({ content: "ok" }),
			session: { handle, cwd },
			evolution: { enabled: false as const, home },
		};

		// Turn 1
		for await (const _event of runQuery({
			...options,
			messages: [{ type: "user", content: "First question: tell me about space." }],
		})) {
			/* drain */
		}

		expect(requests).toHaveLength(1);
		const turn1Messages = requests[0]!;
		// The delivered message contains dynamic task context
		const turn1User = turn1Messages.find((m) => m.type === "user");
		expect(turn1User).toBeDefined();
		expect(turn1User!.content).toContain("First question: tell me about space.");
		expect(turn1User!.content).toContain("[dynamic task context]");

		// Check persisted session
		const sessionWindow = await readSessionWindowAsync(handle.id, cwd, home, 100);
		const persisted = sessionWindow.messages as ConversationMessage[];
		expect(persisted.length).toBeGreaterThanOrEqual(2);

		// persistedToDisplay strips harness markers so user sees clean prompt
		const display = persistedToDisplay(persisted);
		const displayUser = display.find((d) => d.kind === "user");
		expect(displayUser).toBeDefined();
		expect(displayUser!.text).toBe("First question: tell me about space.");

		// Turn 2
		for await (const _event of runQuery({
			...options,
			messages: [
				...persisted,
				{ type: "user", content: "Second question: tell me about the moon." },
			],
		})) {
			/* drain */
		}

		expect(requests).toHaveLength(2);
		const turn2Messages = requests[1]!;

		// Turn 2 MUST have the exact byte-for-byte prefix from Turn 1
		// including the full user message of Turn 1 (with its dynamic task context),
		// so prompt caching achieves a 100% hit on the prefix.
		for (let i = 0; i < turn1Messages.length; i++) {
			const m1 = turn1Messages[i]!;
			const m2 = turn2Messages[i]!;
			expect(m2.type).toBe(m1.type);
			expect(m2.content).toBe(m1.content);
		}
	} finally {
		rmSync(home, { recursive: true, force: true });
		rmSync(cwd, { recursive: true, force: true });
	}
});
