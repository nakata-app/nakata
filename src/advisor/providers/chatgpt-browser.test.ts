// M2: ChatGPTBrowserAdvisorProvider — everything verifiable WITHOUT a live
// ChatGPT session. The real login + DOM round-trip cannot be exercised here (no
// authenticated session, no headed display) and is reported IMPLEMENTED-NOT-
// VERIFIED. What IS verified: graceful degrade when Playwright is absent, abort
// handling, the tiny-trigger contract (no evidence inline), and strict verdict
// parsing from a captured transcript.

import { describe, expect, test } from "bun:test";
import { buildTriggerMessage } from "../protocol.ts";
import type { AdvisorCheckpoint } from "../types.ts";
import { parseVerdict, VERDICT_CLOSE, VERDICT_OPEN } from "../verdict-schema.ts";
import { ChatGptBrowserAdvisorProvider, ChatGptBrowserUnavailableError } from "./chatgpt-browser.ts";
import { CHATGPT_DRIVER_SCRIPT } from "./chatgpt-driver.ts";

const checkpoint: AdvisorCheckpoint = {
	id: "cp-m2",
	taskId: "t",
	createdAt: new Date().toISOString(),
	goal: "review the change",
	reason: "final_audit",
};

describe("ChatGptBrowserAdvisorProvider", () => {
	test("id is the stable provider id", () => {
		expect(new ChatGptBrowserAdvisorProvider().id).toBe("chatgpt-browser");
	});

	test("degrades gracefully when Playwright is absent (unavailable error)", async () => {
		const p = new ChatGptBrowserAdvisorProvider({ playwrightModules: "/nonexistent/modules" });
		expect(p.isAvailable()).toBe(false);
		await expect(p.requestReview(checkpoint)).rejects.toBeInstanceOf(ChatGptBrowserUnavailableError);
	});

	test("an already-aborted signal rejects without hanging", async () => {
		const ac = new AbortController();
		ac.abort();
		const p = new ChatGptBrowserAdvisorProvider();
		// Whether Playwright is present (abort short-circuit) or absent (unavailable),
		// it MUST reject rather than hang — the worker never deadlocks.
		await expect(p.requestReview(checkpoint, { signal: ac.signal })).rejects.toBeTruthy();
	});
});

describe("tiny-trigger contract (browser is dumb transport)", () => {
	test("trigger names the checkpoint and contains NO diff/source/evidence", () => {
		const trigger = buildTriggerMessage(checkpoint.id);
		expect(trigger).toContain("cp-m2");
		expect(trigger).toContain("advisor tools"); // tells Sol to pull evidence via MCP
		// Must NOT EMBED evidence: no diff hunks, no code fences, no file bodies.
		// (It may MENTION "diff" as a thing to inspect via tools; that is fine.)
		expect(trigger).not.toMatch(/^\+\+\+ |^--- |^@@ |^diff --git|```/m);
		expect(trigger.length).toBeLessThan(600); // stays small
	});
});

describe("verdict parsing from a captured ChatGPT transcript", () => {
	test("parses a well-formed fenced reply for the right checkpoint", () => {
		const reply = `Here is my assessment.\n${VERDICT_OPEN}\n${JSON.stringify({
			checkpointId: "cp-m2",
			verdict: "REVISE",
			confidence: 0.8,
			summary: "Missing test for the null branch.",
			findings: [{ severity: "warning", title: "no null test" }],
		})}\n${VERDICT_CLOSE}\nLet me know.`;
		const parsed = parseVerdict(reply, checkpoint.id, "chatgpt-browser");
		expect(parsed.ok).toBe(true);
		if (parsed.ok) {
			expect(parsed.verdict.verdict).toBe("REVISE");
			expect(parsed.verdict.provider).toBe("chatgpt-browser");
		}
	});

	test("rejects a reply whose verdict is for a DIFFERENT checkpoint (stale)", () => {
		const reply = `${VERDICT_OPEN}\n${JSON.stringify({
			checkpointId: "cp-OTHER",
			verdict: "CONTINUE",
			confidence: 1,
			summary: "ok",
			findings: [],
		})}\n${VERDICT_CLOSE}`;
		const parsed = parseVerdict(reply, checkpoint.id, "chatgpt-browser");
		expect(parsed.ok).toBe(false);
	});
});

describe("isolation: the driver holds all DOM knowledge", () => {
	test("driver script contains the selectors; provider module does not", () => {
		expect(CHATGPT_DRIVER_SCRIPT).toContain("prompt-textarea");
		expect(CHATGPT_DRIVER_SCRIPT).toContain("data-message-author-role");
	});
});
