import { describe, test, expect, beforeEach } from "bun:test";
import {
	recordPromptState,
	checkCacheBreak,
	notifyCompaction,
	resetCacheGuard,
} from "./cache-guard";

const SYSTEM = [{ type: "text", text: "you are svelka" }];
const TOOLS = [{ name: "Read" }, { name: "Bash" }];

function snap(over: Partial<Parameters<typeof recordPromptState>[0]> = {}) {
	return recordPromptState({
		model: "test-model",
		system: SYSTEM,
		tools: TOOLS,
		firstMessage: "hello",
		systemChars: 100,
		...over,
	});
}

describe("cache-guard", () => {
	beforeEach(() => resetCacheGuard());

	test("first observation sets baseline, never a break", () => {
		const key = snap();
		expect(checkCacheBreak(key, 50_000, 0)).toBeNull();
	});

	test("stable prefix + stable cache reads: no break", () => {
		let key = snap();
		checkCacheBreak(key, 50_000, 0);
		key = snap();
		expect(checkCacheBreak(key, 50_500, 200)).toBeNull();
	});

	test("small drop (under 2k tokens) is not a break", () => {
		let key = snap();
		checkCacheBreak(key, 50_000, 0);
		key = snap();
		expect(checkCacheBreak(key, 48_500, 0)).toBeNull();
	});

	test("big drop with a system prompt change names the cause", () => {
		let key = snap();
		checkCacheBreak(key, 50_000, 0);
		key = snap({ system: [{ type: "text", text: "you are svelka v2" }], systemChars: 120 });
		const out = checkCacheBreak(key, 1_000, 49_000);
		expect(out).toContain("system prompt changed");
		expect(out).toContain("+20 chars");
	});

	test("big drop with a tool set change names the tool", () => {
		let key = snap();
		checkCacheBreak(key, 50_000, 0);
		key = snap({ tools: [...TOOLS, { name: "WebFetch" }] });
		const out = checkCacheBreak(key, 1_000, 49_000);
		expect(out).toContain("tools changed");
		expect(out).toContain("+WebFetch");
	});

	test("big drop with unchanged prompt under TTL is labeled server-side", () => {
		let key = snap();
		checkCacheBreak(key, 50_000, 0);
		key = snap();
		const out = checkCacheBreak(key, 1_000, 49_000);
		expect(out).toContain("server-side");
	});

	test("compaction suppresses the expected drop", () => {
		let key = snap();
		checkCacheBreak(key, 50_000, 0);
		notifyCompaction("test-model");
		key = snap();
		expect(checkCacheBreak(key, 5_000, 0)).toBeNull();
	});

	test("compaction does not swallow the next genuine break", () => {
		let key = snap();
		checkCacheBreak(key, 50_000, 0);
		notifyCompaction("test-model");
		key = snap();
		expect(checkCacheBreak(key, 5_000, 0)).toBeNull();
		key = snap();
		const out = checkCacheBreak(key, 1_000, 49_000);
		expect(out).toContain("server-side");
	});

	test("model change is named as the cause", () => {
		let key = snap();
		checkCacheBreak(key, 50_000, 0);
		key = recordPromptState({
			model: "test-model",
			system: SYSTEM,
			tools: TOOLS,
			firstMessage: "hello",
			systemChars: 100,
			thinking: { budget: 5000 },
		});
		const out = checkCacheBreak(key, 1_000, 49_000);
		expect(out).toContain("thinking/temperature knob changed");
	});

	test("concurrent conversations (different first message) are isolated", () => {
		const a = snap({ firstMessage: "conversation A" });
		const b = snap({ firstMessage: "conversation B" });
		expect(a).not.toBe(b);
		checkCacheBreak(a, 50_000, 0);
		// B's first observation must not compare against A's baseline.
		expect(checkCacheBreak(b, 1_000, 0)).toBeNull();
	});

	test("keepalive ping refreshes lastCallAt without polluting sequence or false break", () => {
		const m1 = { role: "user", content: "hello" };
		const m2 = { role: "assistant", content: "hi there" };
		const baseMessages = [m1, m2];

		const key = recordPromptState({
			model: "test-model",
			system: SYSTEM,
			tools: TOOLS,
			firstMessage: "hello",
			systemChars: 100,
			messages: baseMessages,
		});
		checkCacheBreak(key, 50_000, 0);

		// Idle keepalive with dummy ping message
		const keepaliveKey = recordPromptState({
			model: "test-model",
			system: SYSTEM,
			tools: TOOLS,
			firstMessage: "hello",
			systemChars: 100,
			messages: [...baseMessages, { role: "user", content: " " }],
			isKeepalive: true,
		});
		expect(keepaliveKey).toBe(key);
		expect(checkCacheBreak(keepaliveKey, 50_000, 0, true)).toBeNull();

		// Real next user turn arrives later
		const realTurnKey = recordPromptState({
			model: "test-model",
			system: SYSTEM,
			tools: TOOLS,
			firstMessage: "hello",
			systemChars: 100,
			messages: [...baseMessages, { role: "user", content: "can you help me write tests?" }],
		});
		expect(realTurnKey).toBe(key);
		// Should NOT claim "message prefix rewritten" or break
		const breakResult = checkCacheBreak(realTurnKey, 50_500, 500);
		expect(breakResult).toBeNull();
	});

	test("names OpenAI wire-format tools by function.name instead of #index", () => {
		const wireTools = [
			{ type: "function", function: { name: "Read", description: "read" } },
			{ type: "function", function: { name: "Edit", description: "edit" } },
		];
		const key = recordPromptState({
			model: "orcache/deepseek/deepseek-v4.1-flash-1214",
			system: SYSTEM,
			tools: wireTools,
			firstMessage: "openai-wire-tools",
			systemChars: 100,
			messages: [{ role: "user", content: "hi" }],
		});
		checkCacheBreak(key, 90_000, 0);
		recordPromptState({
			model: "orcache/deepseek/deepseek-v4.1-flash-1214",
			system: SYSTEM,
			tools: [
				...wireTools,
				{ type: "function", function: { name: "ComputerWait", description: "wait" } },
			],
			firstMessage: "openai-wire-tools",
			systemChars: 100,
			messages: [{ role: "user", content: "hi" }],
		});
		const out = checkCacheBreak(key, 23_000, 67_000);
		expect(out).toContain("tools changed (+ComputerWait)");
		expect(out).not.toContain("+#2");
	});

	test("detects in-place mutation of cached message and nested content/tool objects", () => {
		const nestedMsg = {
			role: "user",
			content: [{ type: "text", text: "original-nested" }],
		};
		const mutTool = {
			name: "Edit",
			parameters: { type: "object", properties: { path: { type: "string" } } },
		};
		const msgs: Array<Record<string, unknown>> = [
			{ role: "user", content: "first" },
			nestedMsg,
			{ role: "assistant", content: "reply" },
		];
		const key = recordPromptState({
			model: "mut-check",
			sessionId: "mut-session",
			system: SYSTEM,
			tools: [mutTool],
			firstMessage: msgs[0],
			systemChars: 100,
			messages: msgs,
		});
		expect(checkCacheBreak(key, 100_000, 0)).toBeNull();

		// Mutate shallow field in place and append a new message
		msgs[0]!.content = "first-mutated";
		const key2 = recordPromptState({
			model: "mut-check",
			sessionId: "mut-session",
			system: SYSTEM,
			tools: [mutTool],
			firstMessage: msgs[0],
			systemChars: 100,
			messages: [...msgs, { role: "user", content: "next" }],
		});
		expect(checkCacheBreak(key2, 70_000, 30_000)).toContain("message prefix rewritten");

		// Mutate nested array element in place
		nestedMsg.content[0]!.text = "nested-mutated";
		const key3 = recordPromptState({
			model: "mut-check",
			sessionId: "mut-session",
			system: SYSTEM,
			tools: [mutTool],
			firstMessage: msgs[0],
			systemChars: 100,
			messages: [...msgs, { role: "user", content: "next" }, { role: "assistant", content: "ok" }],
		});
		expect(checkCacheBreak(key3, 40_000, 30_000)).toContain("message prefix rewritten");

		// Mutate nested tool schema in place while keeping same array/tool references
		mutTool.parameters.properties.path.type = "number";
		const key4 = recordPromptState({
			model: "mut-check",
			sessionId: "mut-session",
			system: SYSTEM,
			tools: [mutTool],
			firstMessage: msgs[0],
			systemChars: 100,
			messages: [...msgs, { role: "user", content: "next" }, { role: "assistant", content: "ok" }],
		});
		expect(checkCacheBreak(key4, 10_000, 30_000)).toContain("tools changed (schema: Edit)");
	});
});
