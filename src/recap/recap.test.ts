import { describe, expect, test } from "bun:test";
import { buildAwaySummary, formatRecapCard, isRecapCurrent, shouldRecap, RECAP_IDLE_MS, RECAP_MAX_LINES } from "./recap.ts";
import type { LLMProvider } from "../provider/provider.ts";

describe("recap", () => {
	test("shouldRecap fires only past the idle threshold", () => {
		const last = 1000;
		expect(shouldRecap(last, last + RECAP_IDLE_MS - 1)).toBe(false);
		expect(shouldRecap(last, last + RECAP_IDLE_MS)).toBe(true);
	});

	test("formatRecapCard renders a short single-line summary under the header", () => {
		const out = formatRecapCard({
			summary: "Svelka recap'ı düzeltildi",
			lastUser: null,
			messageCount: 10,
		});
		expect(out).toBe("※ recap:\nSvelka recap'ı düzeltildi");
	});

	test("formatRecapCard keeps multi-line summaries as their own lines", () => {
		const out = formatRecapCard({
			summary: "İlk satır\nİkinci satır\n  üçüncü  ",
			lastUser: null,
			messageCount: 10,
		});
		expect(out).toBe("※ recap:\nİlk satır\nİkinci satır\nüçüncü");
	});

	test("formatRecapCard caps a chatty summary at RECAP_MAX_LINES non-blank lines", () => {
		const lines = Array.from({ length: 65 }, (_, i) => `satır ${i + 1}`);
		const out = formatRecapCard({ summary: lines.join("\n"), lastUser: null, messageCount: 10 });
		const body = out.slice("※ recap:\n".length).split("\n");
		expect(body.length).toBe(RECAP_MAX_LINES);
		expect(body[0]).toBe("satır 1");
		expect(body[RECAP_MAX_LINES - 1]).toBe(`satır ${RECAP_MAX_LINES}`);
	});

	test("buildAwaySummary passes previousSummary and focus without stripping technical detail", async () => {
		let capturedMessages: Array<{ type: string; content: unknown }> = [];
		const provider: Partial<LLMProvider> = {
			completeSync: async (request) => {
				capturedMessages = request.messages as Array<{ type: string; content: unknown }>;
				return "**Goal & Scope**\n- Fix `src/recap/recap.ts`.\n\n**Completed & Verified**\n- Tested.\n\n**In Progress / Open Issues**\n- None\n\n**Next Steps**\n- None";
			},
		};
		const out = await buildAwaySummary(
			[{ type: "user", content: "recap status" }],
			provider as LLMProvider,
			"test-model",
			{ previousSummary: "Prior compacted work in src/tools/bash.ts", focus: "oauth flow" },
		);
		expect(out?.summary).toContain("src/recap/recap.ts");
		expect(capturedMessages[0]?.type).toBe("system");
		expect(String(capturedMessages[0]?.content)).toContain("src/tools/bash.ts");
		const promptMsg = String(capturedMessages[capturedMessages.length - 1]?.content);
		expect(promptMsg).toContain("**Goal & Scope**");
		expect(promptMsg).toContain("**Completed & Verified**");
		expect(promptMsg).toContain("Focus especially on: oauth flow");
	});

	test("formatRecapCard preserves the blank line between the two sections", () => {
		const out = formatRecapCard({
			summary: "1) Devam edilen iş\n- bir\n\n\n2) Sıradaki adım\n- iki\n\n",
			lastUser: null,
			messageCount: 10,
		});
		expect(out).toBe(
			"※ recap:\n1) Devam edilen iş\n- bir\n\n2) Sıradaki adım\n- iki",
		);
	});

	test("formatRecapCard survives an empty summary", () => {
		expect(formatRecapCard({ summary: "   ", lastUser: null, messageCount: 5 })).toBe(
			"※ recap:\n",
		);
	});

	test("operator cancellation propagates through the recap provider call", async () => {
		const controller = new AbortController();
		let sawSignal = false;
		const provider: Partial<LLMProvider> = {
			completeSync: async (request) => {
				sawSignal = request.signal === controller.signal;
				controller.abort(new Error("Esc"));
				return "should not be accepted";
			},
		};
		let threw = false;
		try {
			await buildAwaySummary(
				[{ type: "user", content: "fix the bug" }],
				provider as LLMProvider,
				"test-model",
				{ signal: controller.signal },
			);
		} catch {
			threw = true;
		}
		expect(sawSignal).toBe(true);
		expect(threw).toBe(true);
	});

	// Regression (2026-10-30): a real model failure (402 balance, bad model id)
	// used to be swallowed as null, so /recap showed nothing and the cause was
	// undebuggable. It must now throw with the model id in the message.
	test("model failure throws with the model id instead of returning null", async () => {
		const provider: Partial<LLMProvider> = {
			completeSync: async () => {
				throw new Error("402 Insufficient Balance");
			},
		};
		let message = "";
		try {
			await buildAwaySummary(
				[{ type: "user", content: "fix the bug" }],
				provider as LLMProvider,
				"deepseek-flash",
			);
		} catch (error) {
			message = error instanceof Error ? error.message : String(error);
		}
		expect(message).toContain("deepseek-flash");
		expect(message).toContain("402 Insufficient Balance");
	});

	// Regression: a recap built for session A must never be applied once the
	// user has navigated to a different session B (a stale-callback / TOCTOU
	// hazard — buildAwaySummary is a multi-second async model call with no busy
	// gate, so a /resume or fresh-session switch can land in the window between
	// the call starting and its promise resolving).
	describe("isRecapCurrent", () => {
		test("same session id: the recap is still current", () => {
			expect(isRecapCurrent("session-a", "session-a")).toBe(true);
		});

		test("different session id: the user navigated away, the recap is stale", () => {
			expect(isRecapCurrent("session-a", "session-b")).toBe(false);
		});

		test("end-to-end: a recap that resolves AFTER a session switch is correctly rejected", async () => {
			// Simulate the real timing: the away-timer captures the session id
			// BEFORE the async model call, exactly like entry.ts's awayTimer.
			const recapSessionId = "session-a";
			let resolveModelCall: (text: string) => void = () => {};
			const slowProvider: Partial<LLMProvider> = {
				completeSync: () =>
					new Promise<string>((resolve) => {
						resolveModelCall = resolve;
					}),
			};
			const pending = buildAwaySummary(
				[{ type: "user", content: "fix the bug" }],
				slowProvider as LLMProvider,
				"test-model",
			);
			// The user switches sessions WHILE the model call is still in flight.
			let currentSessionId = "session-b";
			// The model call finally resolves, long after the switch.
			resolveModelCall("Here is what you were doing...");
			const recap = await pending;
			expect(recap).not.toBeNull();
			// The caller's real guard: must reject applying this recap now.
			expect(isRecapCurrent(recapSessionId, currentSessionId)).toBe(false);
			// Sanity: had the user NOT switched, the same recap would be accepted.
			currentSessionId = "session-a";
			expect(isRecapCurrent(recapSessionId, currentSessionId)).toBe(true);
		});
	});
});
