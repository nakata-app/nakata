// Runtime contract tests for the DUAL-CHANNEL agent activity stream, exercised
// against the REAL runQuery orchestrator with a stub provider. Brief public
// prose that precedes a tool call is held and emitted as one `activity`
// narration row (never duplicated as assistant text); prose that outgrows the
// protective cap streams as ordinary conversation text:
//
//   • brief pre-tool text becomes exactly one `activity` row.
//   • long pre-tool prose stays `text`, never `activity`.
//   • hidden reasoning NEVER leaks into text or activity channels.
//   • turn/done/error boundaries release any leftover candidate as text.
//   • tool_call events pass through so the downstream projection
//     (buildActivityStream) can group them by phase.
//
// Everything asserted here is DERIVED from observable events, per the contract.

import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runQuery } from "./query.ts";
import { createSession } from "../session/jsonl-store.ts";
import type { EngineEvent } from "./engine.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { CompletionEvent } from "../types/core.ts";

function stubProvider(events: CompletionEvent[]): LLMProvider {
	return {
		type: "openai" as never,
		model: "stub",
		async *complete() {
			for (const e of events) yield e;
		},
		async completeSync() {
			return "";
		},
		async healthCheck() {
			return true;
		},
		async listModels() {
			return ["stub"];
		},
	} as unknown as LLMProvider;
}

function homeAndCwd() {
	const home = mkdtempSync(join(tmpdir(), "act-actv-home-"));
	const cwd = mkdtempSync(join(tmpdir(), "act-actv-cwd-"));
	return { home, cwd };
}

async function collect(gen: AsyncGenerator<EngineEvent>): Promise<EngineEvent[]> {
	const out: EngineEvent[] = [];
	for await (const ev of gen) out.push(ev);
	return out;
}

// A stub tool call the engine will surface as a tool_call event.
function toolCall(name: string, input: Record<string, unknown> = {}) {
	return { id: `c-${name}-${Math.random().toString(36).slice(2)}`, name, input };
}

const baseOpts = (
	provider: LLMProvider,
	session: { cwd: string; handle: { id: string; path: string } },
	home: string,
	extra: Partial<Record<string, unknown>> = {},
) => ({
	provider,
	model: "stub",
	systemPrompt: "sys",
	maxTokens: 256,
	tools: [],
	executeTool: async () => ({ content: "ok" }),
	messages: [{ type: "user" as const, content: "do the work" }],
	session,
	evolution: { enabled: false as const, home },
	// Narration routing must not depend on whatever correction rules the host
	// profile learned: the greeting filter rewrites short pre-tool text.
	corrections: { enabled: false as const },
	...extra,
});

describe("runQuery typed activity stream (runtime contract)", () => {
	test("long streamed pre-tool prose stays text, never becomes activity", async () => {
		const { home, cwd } = homeAndCwd();
		const handle = createSession(cwd, home);
		const prose = "Bu incelemede yapılandırma dosyasının hangi sırayla okunduğunu ve ortam değişkenlerinin hangi koşulda uygulandığını ayrıntılarıyla kontrol ediyorum. ".repeat(3)
			+ "Şimdi ayarları ve key çözümleme mantığını okuyayım.";
		const chunks = Array.from({ length: Math.ceil(prose.length / 7) }, (_, index) => ({
			type: "text" as const,
			content: prose.slice(index * 7, (index + 1) * 7),
		}));
		const provider = stubProvider([
			...chunks,
			{ type: "tool_call", toolCall: toolCall("Read", { path: "src/a.ts" }) } as CompletionEvent,
			{ type: "done", stopReason: "stop", outcome: "INCONCLUSIVE" } as CompletionEvent,
		]);
		const events = await collect(runQuery(baseOpts(provider, { cwd, handle }, home, { maxTurns: 1 })));
		expect(events.filter((event) => event.type === "activity")).toEqual([]);
		expect(events.filter((event) => event.type === "text").map((event) => event.content ?? "").join("")).toBe(prose);
	});

	test("all pre-tool prose reaches the stream before its tool_call", async () => {
		const { home, cwd } = homeAndCwd();
		const handle = createSession(cwd, home);
		// Long enough that the stream guard holds a tail of words back.
		const prose = "Önce yapılandırma dosyasını okuyup ortam değişkenlerinin hangi sırayla uygulandığını kontrol edeceğim, sonra sonucu yazacağım.";
		const provider = stubProvider([
			...prose.split(/(?<= )/).map((content) => ({ type: "text" as const, content })),
			{ type: "tool_call", toolCall: toolCall("Read", { path: "src/a.ts" }) } as CompletionEvent,
			{ type: "done", stopReason: "stop", outcome: "INCONCLUSIVE" } as CompletionEvent,
		]);
		const events = await collect(runQuery(baseOpts(provider, { cwd, handle }, home, { maxTurns: 1 })));
		const callAt = events.findIndex((event) => event.type === "tool_call");
		expect(callAt).toBeGreaterThan(-1);
		const before = events.slice(0, callAt);
		const narration = before.find((e) => e.type === "activity");
		expect(narration?.activity?.message).toContain("yapılandırma dosyasını");
		// Narration is one row, never duplicated into assistant text.
		expect(before.filter((e) => e.type === "text").map((e) => e.content ?? "").join("")).toBe("");
		const after = events.slice(callAt).filter((e) => e.type === "text").map((e) => e.content ?? "").join("");
		expect(after).toBe("");
	});

	test("brief pre-tool text becomes one activity row, not assistant text", async () => {
		const { home, cwd } = homeAndCwd();
		const handle = createSession(cwd, home);
		const provider = stubProvider([
			{ type: "text", content: "Şimdi handler'ı düzenliyorum." },
			{ type: "tool_call", toolCall: toolCall("Edit", { path: "src/a.ts" }) } as CompletionEvent,
			{ type: "done", stopReason: "stop", outcome: "INCONCLUSIVE" } as CompletionEvent,
		]);
		const events = await collect(
			runQuery(baseOpts(provider, { cwd, handle }, home, { maxTurns: 1 })) as AsyncGenerator<EngineEvent>,
		);

		// Dual channel: the brief prose becomes one narration row only.
		const activities = events.filter((e) => e.type === "activity");
		expect(activities).toHaveLength(1);
		expect(activities[0].activity?.message).toContain("düzenliyorum");
		expect(activities[0].activity?.phase).toBe("implementing");
		expect(
			events.filter((e) => e.type === "text").map((e) => e.content ?? "").join(""),
		).toBe("");
		// The tool call still passes through for downstream phase grouping.
		expect(events.some((e) => e.type === "tool_call")).toBe(true);
	});

	test("hidden reasoning never leaks into text or activity channels", async () => {
		const { home, cwd } = homeAndCwd();
		const handle = createSession(cwd, home);
		const secret = "SECRET_CHAIN_OF_THOUGHT_DO_NOT_SHOW";
		const provider = stubProvider([
			{ type: "thinking", content: `${secret} — internal only` } as CompletionEvent,
			{ type: "text", content: "Dosyayı okuyorum." },
			{ type: "tool_call", toolCall: toolCall("Read", { path: "src/a.ts" }) } as CompletionEvent,
			{ type: "done", stopReason: "stop", outcome: "INCONCLUSIVE" } as CompletionEvent,
		]);
		const events = await collect(
			runQuery(baseOpts(provider, { cwd, handle }, home, { maxTurns: 1 })) as AsyncGenerator<EngineEvent>,
		);

		// The thinking content must appear in NO text or activity message.
		for (const ev of events.filter((e) => e.type === "text" || e.type === "activity")) {
			expect(ev.content ?? ev.activity?.message ?? "").not.toContain(secret);
		}
		// Only the model's public prose becomes the narration row.
		const activities = events.filter((e) => e.type === "activity");
		expect(activities).toHaveLength(1);
		expect(activities[0].activity?.message).toBe("Dosyayı okuyorum.");
	});

	test("leftover text on done is released as normal assistant text", async () => {
		const { home, cwd } = homeAndCwd();
		const handle = createSession(cwd, home);
		const provider = stubProvider([
			{ type: "text", content: "Kısa bir kapanış notu." },
			{ type: "done", stopReason: "stop", outcome: "INCONCLUSIVE" } as CompletionEvent,
		]);
		const events = await collect(
			runQuery(baseOpts(provider, { cwd, handle }, home, { maxTurns: 1 })) as AsyncGenerator<EngineEvent>,
		);

		// No following action → never an activity row.
		expect(events.some((e) => e.type === "activity")).toBe(false);
		// It surfaces as normal assistant text instead (never silently lost).
		const textJoined = events
			.filter((e) => e.type === "text")
			.map((e) => e.content ?? "")
			.join("");
		expect(textJoined).toContain("kapanış notu");
	});

	test("a failed tool result keeps the narration row and marks recovery", async () => {
		const { home, cwd } = homeAndCwd();
		const handle = createSession(cwd, home);
		const provider = stubProvider([
			{ type: "text", content: "Deniyorum." },
			{ type: "tool_call", toolCall: toolCall("MysteryTool", {}) } as CompletionEvent,
			{ type: "done", stopReason: "stop", outcome: "INCONCLUSIVE" } as CompletionEvent,
		]);
		const events = await collect(
			runQuery(
				baseOpts(provider, { cwd, handle }, home, {
					executeTool: async () => ({ content: "boom", isError: true }),
					maxTurns: 1,
				}),
			) as AsyncGenerator<EngineEvent>,
		);

		// The pre-tool prose is one narration row; the failure adds no duplicate.
		const activities = events.filter((e) => e.type === "activity");
		expect(activities).toHaveLength(1);
		expect(activities[0].activity?.message).toContain("Deniyorum.");
		expect(
			events.filter((e) => e.type === "text").map((e) => e.content ?? "").join(""),
		).toBe("");
	});
});
