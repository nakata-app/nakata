import { describe, expect, test } from "bun:test";
import { autoRouteModel, countUserTurns, inferTaskPromptType } from "../agent/query-routing.ts";
import type { QueryOptions } from "../agent/query.ts";
import type { ConversationMessage } from "../types/core.ts";
import { lookupModelPrice } from "./pricing.ts";
import {
	estimateTaskProfile,
	isVisionCapableModel,
	modelsForProvider,
	pickCheapestAdequate,
} from "./router.ts";

const user = (content: string): ConversationMessage => ({ type: "user", content });
const toolResult = (i: number): ConversationMessage => ({
	type: "tool_result",
	toolCallId: String(i),
	toolName: "bash",
	content: "ok",
});

function route(
	model: string,
	messages: ConversationMessage[],
	providerType: string,
	overrides: { modelPinned?: boolean; autoRoute?: boolean } = {},
): string {
	const opts = {
		model,
		messages,
		provider: { type: providerType },
		session: { handle: { path: "/tmp/gen045-fixture.jsonl" }, cwd: "/tmp" },
		autoRoute: true,
		...overrides,
	} as unknown as QueryOptions;
	autoRouteModel(opts);
	return opts.model;
}

describe("GEN-045 conversation-aware routing: 6/6 accuracy criteria", () => {
	test("1/6: images retain vision capability and route away from premium", () => {
		const messages: ConversationMessage[] = [{
			type: "user", content: "Describe this picture",
			images: [{ data: "abc", mediaType: "image/png" }],
		}];
		expect(inferTaskPromptType(messages)).toBe("vision");
		expect(estimateTaskProfile(100, countUserTurns(messages), "vision").hasVision).toBe(true);
		const chosen = route("gpt-5.4", messages, "openai");
		expect(chosen).not.toBe("gpt-5.4");
		const price = lookupModelPrice(chosen);
		expect(price).toBeDefined();
		expect(isVisionCapableModel(chosen, price!)).toBe(true);
	});

	test("2/6: short talk is chat, not heavy tools, and uses cheap Haiku", () => {
		for (const prompt of ["merhaba, nasılsın?", "what is a closure?"]) {
			const messages = [user(prompt)];
			expect(inferTaskPromptType(messages)).toBe("chat");
			expect(estimateTaskProfile(100, 1, inferTaskPromptType(messages)).heavyTools).toBe(false);
			expect(route("claude-opus-5", messages, "anthropic")).toBe("claude-haiku-5-5");
		}
	});

	test("3/6: JSON-only schema request is structured", () => {
		const messages = [user("Return ONLY valid JSON matching the schema")];
		expect(inferTaskPromptType(messages)).toBe("structured");
		expect(estimateTaskProfile(500, 1, inferTaskPromptType(messages)).needsStructured).toBe(true);
		expect(inferTaskPromptType([user("sadece geçerli json")])).toBe("structured");
	});

	test("4/6: four prior tool results imply heavy tools and real turn count", () => {
		const messages = [user("start"), ...[0, 1, 2, 3].map(toolResult), user("continue"), user("finish")];
		expect(inferTaskPromptType(messages)).toBe("tool-heavy");
		expect(countUserTurns(messages)).toBe(3);
		expect(estimateTaskProfile(100, countUserTurns(messages), inferTaskPromptType(messages)).heavyTools).toBe(true);
		const callHistory: ConversationMessage[] = [
			user("do it"),
			{ type: "assistant", content: "", toolCalls: [0, 1, 2, 3].map((i) => ({
				id: String(i), name: "bash", input: {},
			})) },
		];
		expect(inferTaskPromptType(callHistory)).toBe("tool-heavy");
	});

	test("5/6: code/file request has heavy tools", () => {
		const messages = [user("Fix the bug in src/agent/query.ts")];
		expect(inferTaskPromptType(messages)).toBe("code");
		expect(estimateTaskProfile(250, 1, inferTaskPromptType(messages)).heavyTools).toBe(true);
		expect(inferTaskPromptType([user("testleri çalıştır")])).toBe("tool-heavy");
	});

	test("6/6: manual model pinning and disabled auto-route never mutate model", () => {
		const messages = [user("merhaba")];
		expect(route("claude-opus-5", messages, "anthropic", { modelPinned: true })).toBe("claude-opus-5");
		expect(route("claude-opus-5", messages, "anthropic", { autoRoute: false })).toBe("claude-opus-5");
		expect(countUserTurns([])).toBe(1);
	});

	test("hybrid vision+JSON+code retains all concurrent requirements", () => {
		const messages: ConversationMessage[] = [{
			type: "user",
			content: "Fix src/agent/query.ts and Return ONLY valid JSON",
			images: [{ data: "abc", mediaType: "image/png" }],
		}];
		expect(inferTaskPromptType(messages)).toBe("vision");
		// Vision candidate selection must not silently fall back to gateway text-only slugs.
		const chosen = route("gpt-5.4", messages, "openai");
		expect(isVisionCapableModel(chosen, lookupModelPrice(chosen)!)).toBe(true);
	});
});

describe("GEN-045 gateway-slug image safety: 5/5 blocked family criteria", () => {
	const blocked = [
		"evren/deepseek-v4.1-flash",
		"ollama/deepseek-v4.1-flash",
		"ollama/glm-5.3",
		"refuseless/deepseek-v4.1-flash-abliterated",
		"nvidia/nemotron-3-ultra-550b-a55b:free",
	];
	for (const [index, model] of blocked.entries()) {
		test(`${index + 1}/5: excludes ${model} for image input`, () => {
			const profile = estimateTaskProfile(3000, 1, "vision");
			const result = pickCheapestAdequate(profile, [model, "gpt-5.4-mini"]);
			expect(isVisionCapableModel(model, lookupModelPrice(model)!)).toBe(false);
			expect(result?.model).toBe("gpt-5.4-mini");
		});
	}
	test("explicit -vision/-vl models override text-only family markers", () => {
		expect(isVisionCapableModel("deepseek-v4-flash-vision-exp", lookupModelPrice("deepseek-v4.1-flash")!)).toBe(true);
		expect(isVisionCapableModel("ollama/glm-5-vl", lookupModelPrice("ollama/glm-5.3")!)).toBe(true);
	});
});

describe("GEN-045 structured/deep adequacy and tie-breaks: 4/4 criteria", () => {
	test("1/4: structured schema output avoids free model when paid available", () => {
		const profile = estimateTaskProfile(3500, 2, "structured");
		expect(pickCheapestAdequate(profile, ["evren/deepseek-v4.1-flash", "gpt-5.4-mini"])?.model).toBe("gpt-5.4-mini");
	});

	test("2/4: deep turns avoid free but preserve free-only fallback", () => {
		const profile = estimateTaskProfile(12_000, 6, "chat");
		expect(pickCheapestAdequate(profile, ["evren/deepseek-v4.1-flash", "gpt-5.4-mini"])?.model).toBe("gpt-5.4-mini");
		expect(pickCheapestAdequate(profile, ["evren/deepseek-v4.1-flash"])?.model).toBe("evren/deepseek-v4.1-flash");
	});

	test("3/4: first adequate equal-cost model remains active (0 switches)", () => {
		const profile = estimateTaskProfile(3000, 1, "chat");
		expect(pickCheapestAdequate(profile, ["gemini-3.6-flash", "gemini-3.5-flash"])?.model).toBe("gemini-3.6-flash");
		expect(pickCheapestAdequate(profile, ["gemini-3.5-flash", "gemini-3.6-flash"])?.model).toBe("gemini-3.5-flash");
		// The Lite pair shares exact pricing and is also present in the Gemini catalog.
		expect(route("gemini-3.1-flash-lite", [user("hello")], "gemini")).toBe("gemini-3.1-flash-lite");
	});

	test("4/4: with zero prompt tokens, lower output price wins over current", () => {
		const profile = estimateTaskProfile(0, 1, "chat");
		expect(pickCheapestAdequate(profile, ["gpt-5.4-mini", "gpt-5.4-nano"])?.model).toBe("gpt-5.4-nano");
		expect(modelsForProvider(["gpt-5.4-mini", "gemini-3.6-flash"], "gemini")).toEqual(["gemini-3.6-flash"]);
	});
});
