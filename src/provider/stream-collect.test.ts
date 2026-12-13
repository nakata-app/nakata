import { afterEach, describe, expect, test } from "bun:test";
import { AnthropicProvider } from "./anthropic.ts";
import { EvolutionBrokerProvider } from "./evolution-broker.ts";
import { OpenAIProvider } from "./openai.ts";
import { collectCompletionText, maxToolArgumentChars } from "./stream-collect.ts";
import { ZenithProvider } from "./zenith.ts";
import type { CompletionEvent, CompletionRequest } from "../types/core.ts";

async function* events(...list: CompletionEvent[]): AsyncGenerator<CompletionEvent> {
	for (const event of list) yield event;
}
const text = (content: string) => ({ type: "text", content }) as CompletionEvent;
const thinking = (content: string) => ({ type: "thinking", content }) as CompletionEvent;
const error = (message?: string) => ({ type: "error", error: message }) as CompletionEvent;

describe("collectCompletionText", () => {
	test("joins text events in order", async () => {
		expect(await collectCompletionText(events(text("a"), text("b"), text("c")))).toBe("abc");
	});

	test("ignores thinking unless asked to fall back to it", async () => {
		expect(await collectCompletionText(events(thinking("plan"), text("answer")))).toBe("answer");
		expect(await collectCompletionText(events(thinking("plan")))).toBe("");
	});

	test("falls back to thinking only when no final text arrived", async () => {
		expect(await collectCompletionText(events(thinking("r1"), thinking("r2")), { fallbackToThinking: true })).toBe("r1r2");
		expect(await collectCompletionText(events(thinking("r"), text("final")), { fallbackToThinking: true })).toBe("final");
	});

	test("throws a stream error instead of returning an empty string", async () => {
		await expect(collectCompletionText(events(text("partial"), error("rate limited")))).rejects.toThrow("rate limited");
		await expect(collectCompletionText(events(error()), { errorFallback: "wire failed" })).rejects.toThrow("wire failed");
		await expect(collectCompletionText(events(error()))).rejects.toThrow("provider stream error");
	});
});

describe("maxToolArgumentChars", () => {
	const original = process.env.SVELKA_MAX_TOOL_ARGUMENT_CHARS;
	afterEach(() => {
		if (original === undefined) delete process.env.SVELKA_MAX_TOOL_ARGUMENT_CHARS;
		else process.env.SVELKA_MAX_TOOL_ARGUMENT_CHARS = original;
	});

	test("defaults to 8 MiB", () => {
		delete process.env.SVELKA_MAX_TOOL_ARGUMENT_CHARS;
		expect(maxToolArgumentChars()).toBe(8 * 1024 * 1024);
	});

	test("honours a positive integer override and ignores anything else", () => {
		process.env.SVELKA_MAX_TOOL_ARGUMENT_CHARS = "4096";
		expect(maxToolArgumentChars()).toBe(4096);
		for (const bad of ["0", "-5", "1.5", "lots"]) {
			process.env.SVELKA_MAX_TOOL_ARGUMENT_CHARS = bad;
			expect(maxToolArgumentChars()).toBe(8 * 1024 * 1024);
		}
	});
});

// Each provider's completeSync keeps its own pre-dedup semantics.
describe("completeSync per provider", () => {
	const request = { model: "m", messages: [] } as unknown as CompletionRequest;
	function scripted<T extends object>(provider: T, ...list: CompletionEvent[]): T {
		(provider as unknown as { complete: () => AsyncGenerator<CompletionEvent> }).complete = () => events(...list);
		return provider;
	}

	test("openai falls back to reasoning when a route returns no final text", async () => {
		const provider = scripted(new OpenAIProvider({ type: "openai", model: "m", baseUrl: "https://openai.test/v1", apiKey: "k" }), thinking("only reasoning"));
		expect(await provider.completeSync(request)).toBe("only reasoning");
	});

	test("anthropic does not fall back to thinking and uses the generic error text", async () => {
		const provider = new AnthropicProvider({ type: "anthropic", model: "m", apiKey: "k" });
		expect(await scripted(provider, thinking("hidden")).completeSync(request)).toBe("");
		await expect(scripted(provider, error()).completeSync(request)).rejects.toThrow("provider stream error");
	});

	test("zenith and the evolution broker keep their own error text", async () => {
		const zenith = scripted(new ZenithProvider({ type: "zenith", model: "m", baseUrl: "https://zenith.test/v1", apiKey: "k" }), error());
		await expect(zenith.completeSync(request)).rejects.toThrow("zenith provider stream error");
		const broker = scripted(new EvolutionBrokerProvider("openai", "m"), text("x"), error());
		await expect(broker.completeSync(request)).rejects.toThrow("evolution broker request failed");
	});
});
