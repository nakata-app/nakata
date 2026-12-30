import { describe, expect, test } from "bun:test";
import {
	ANTHROPIC_MAX_BREAKPOINTS,
	applyRollingMessageCacheBreakpoints,
	capAnthropicCacheBreakpoints,
	countAnthropicCacheBreakpoints,
	type AnthropicWireBody,
} from "./anthropic-cache-breakpoints.ts";

describe("capAnthropicCacheBreakpoints", () => {
	test("no-op when wire body has <= 4 breakpoints", () => {
		const body: AnthropicWireBody = {
			tools: [{ name: "Read", cache_control: { type: "ephemeral" } }],
			system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }],
			messages: [
				{ role: "user", content: [{ type: "text", text: "u1", cache_control: { type: "ephemeral" } }] },
				{ role: "assistant", content: [{ type: "text", text: "a1", cache_control: { type: "ephemeral" } }] },
			],
		};
		const kept = capAnthropicCacheBreakpoints(body);
		expect(kept).toBe(4);
		expect(countAnthropicCacheBreakpoints(body)).toBe(4);
	});

	test("caps 7 markers (even when ALL carry ttl:'1h') to strictly 4, keeping static anchor + two newest message markers", () => {
		const oneHour = () => ({ type: "ephemeral" as const, ttl: "1h" });
		const body: AnthropicWireBody = {
			tools: [{ name: "Read", description: "x".repeat(400), cache_control: oneHour() }],
			system: [
				{ type: "text", text: "sys-1".repeat(80), cache_control: oneHour() },
				{ type: "text", text: "sys-2".repeat(80), cache_control: oneHour() },
			],
			messages: [
				{ role: "user", content: [{ type: "text", text: "m1".repeat(300), cache_control: oneHour() }] },
				{ role: "assistant", content: [{ type: "text", text: "m2".repeat(300), cache_control: oneHour() }] },
				{ role: "user", content: [{ type: "text", text: "m3".repeat(50), cache_control: oneHour() }] },
				{ role: "assistant", content: [{ type: "text", text: "m4".repeat(50), cache_control: oneHour() }] },
			],
		};
		expect(countAnthropicCacheBreakpoints(body)).toBe(7);

		const kept = capAnthropicCacheBreakpoints(body, ANTHROPIC_MAX_BREAKPOINTS);
		expect(kept).toBe(4);
		expect(countAnthropicCacheBreakpoints(body)).toBe(4);

		// First static anchor (tools[0]) preserved
		expect((body.tools as Record<string, unknown>[])[0]?.cache_control).toEqual(oneHour());
		// Two newest message markers (m3 and m4) preserved together
		const msgs = body.messages as { content: Record<string, unknown>[] }[];
		expect(msgs[2]!.content[0]?.cache_control).toEqual(oneHour());
		expect(msgs[3]!.content[0]?.cache_control).toEqual(oneHour());
	});

	test("prioritizes subset-pinned ttl marker over unpinned middle markers", () => {
		const plain = () => ({ type: "ephemeral" as const });
		const pinned = () => ({ type: "ephemeral" as const, ttl: "1h" });
		const body: AnthropicWireBody = {
			tools: [{ name: "Read", description: "t".repeat(100), cache_control: plain() }],
			system: [
				{ type: "text", text: "s1".repeat(100), cache_control: pinned() },
				{ type: "text", text: "s2".repeat(500), cache_control: plain() },
			],
			messages: [
				{ role: "user", content: [{ type: "text", text: "m1".repeat(50), cache_control: plain() }] },
				{ role: "assistant", content: [{ type: "text", text: "m2".repeat(50), cache_control: plain() }] },
			],
		};
		const kept = capAnthropicCacheBreakpoints(body, 4);
		expect(kept).toBe(4);
		expect((body.system as Record<string, unknown>[])[0]?.cache_control).toEqual(pinned());
		expect((body.system as Record<string, unknown>[])[1]?.cache_control).toBeUndefined();
	});

	test("limit=0 strips all cache_control markers cleanly", () => {
		const body: AnthropicWireBody = {
			system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }],
			messages: [{ role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] }],
		};
		expect(capAnthropicCacheBreakpoints(body, 0)).toBe(0);
		expect(countAnthropicCacheBreakpoints(body)).toBe(0);
	});
});

describe("applyRollingMessageCacheBreakpoints", () => {
	test("marks both newest and second-newest messages while skipping thinking blocks", () => {
		const msgs: { role: string; content: string | Record<string, unknown>[] }[] = [
			{ role: "user", content: "first turn" },
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "internal" },
					{ type: "text", text: "done" },
				],
			},
			{
				role: "user",
				content: [{ type: "tool_result", tool_use_id: "tu_1", content: "ok" }],
			},
		];
		applyRollingMessageCacheBreakpoints(msgs, () => ({ type: "ephemeral" }));
		// Oldest message untouched
		expect(typeof msgs[0]!.content).toBe("string");
		// Second-newest assistant message: thinking untouched, text block marked
		const aBlocks = msgs[1]!.content as Record<string, unknown>[];
		expect(aBlocks[0]!.cache_control).toBeUndefined();
		expect(aBlocks[1]!.cache_control).toEqual({ type: "ephemeral" });
		// Newest message marked
		const uBlocks = msgs[2]!.content as Record<string, unknown>[];
		expect(uBlocks[0]!.cache_control).toEqual({ type: "ephemeral" });
	});
});

test("wide assistant turns keep the preceding request boundary within reach", () => {
	for (const size of [19, 20, 32]) {
		const calls = Array.from({ length: size }, (_, i) => ({ type: "tool_use", id: "t" + i }));
		const msgs: { role: string; content: string | Record<string, unknown>[] }[] = [
			{ role: "user", content: "review these files" },
			{ role: "assistant", content: calls },
			{ role: "user", content: calls.map(c => ({ type: "tool_result", tool_use_id: c.id, content: "ok" })) },
		];
		applyRollingMessageCacheBreakpoints(msgs, () => ({ type: "ephemeral" }));
		expect(countAnthropicCacheBreakpoints({ messages: msgs })).toBe(2);
		expect(Array.isArray(msgs[0]!.content)).toBe(size >= 20);
		expect("cache_control" in calls.at(-1)!).toBe(size < 20);
	}
});
