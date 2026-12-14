#!/usr/bin/env bun
// Smoke test: the retry provider decorator (withRetry). Critical error-handling:
// retries clean retryable failures, never retries after content was streamed
// (would duplicate), gives up after maxRetries. smoke-findings only covered the
// zero-events edge; this covers the core retry behaviours. Fast: baseDelayMs=1.

import { withRetry } from "../src/agent/retry.ts";
import type { LLMProvider } from "../src/provider/provider.ts";
import type { CompletionEvent } from "../src/types/core.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

// A provider whose Nth complete() call replays the Nth scripted event list (the
// last script repeats once scripts run out). Counts how many attempts ran.
function scripted(scripts: CompletionEvent[][]): { provider: LLMProvider; attempts: () => number } {
	let n = 0;
	const provider = {
		type: "openai",
		model: "test",
		async *complete() {
			const idx = n;
			n++;
			for (const e of scripts[Math.min(idx, scripts.length - 1)] ?? []) yield e;
		},
		async completeSync() {
			return "";
		},
		async healthCheck() {
			return true;
		},
		async listModels() {
			return ["test"];
		},
	} as unknown as LLMProvider;
	return { provider, attempts: () => n };
}

async function collect(p: LLMProvider): Promise<CompletionEvent[]> {
	const out: CompletionEvent[] = [];
	for await (const e of p.complete({ model: "test", systemPrompt: "", messages: [], tools: [], maxTokens: 10 })) out.push(e);
	return out;
}

const FAST = { maxRetries: 3, baseDelayMs: 1, maxDelayMs: 2 };
const REQ = { model: "test", systemPrompt: "", messages: [], tools: [], maxTokens: 10 };
const err = (status: number, retryable?: boolean): CompletionEvent =>
	({ type: "error", error: `e${status}`, status, ...(retryable !== undefined && { retryable }) }) as CompletionEvent;

// A provider whose completeSync runs `impl(call)` (1-based). impl may throw to
// simulate a transient/fatal failure; the value it returns is the success path.
function syncScripted(impl: (call: number) => string): { provider: LLMProvider; calls: () => number } {
	let n = 0;
	const provider = {
		type: "openai",
		model: "test",
		async *complete() {},
		async completeSync() {
			n++;
			return impl(n);
		},
		async healthCheck() {
			return true;
		},
		async listModels() {
			return ["test"];
		},
	} as unknown as LLMProvider;
	return { provider, calls: () => n };
}

async function main(): Promise<void> {
	// ── retryable clean failure -> retries -> succeeds ─────────────────────────
	{
		const { provider, attempts } = scripted([[err(503)], [{ type: "text", content: "ok" }, { type: "done", stopReason: "stop" }]]);
		const ev = await collect(withRetry(provider, FAST));
		check("retryable error then success: final output has no error", !ev.some((e) => e.type === "error"));
		check("retryable error then success: content delivered", ev.some((e) => e.type === "text" && e.content === "ok"));
		check("retryable error then success: retried exactly once (2 attempts)", attempts() === 2);
	}

	// ── non-retryable failure -> NO retry -> surfaced immediately ──────────────
	{
		const { provider, attempts } = scripted([[err(400, false)]]);
		const ev = await collect(withRetry(provider, FAST));
		check("non-retryable error surfaces", ev.some((e) => e.type === "error"));
		check("non-retryable error is NOT retried (1 attempt)", attempts() === 1);
	}

	// ── always-retryable -> gives up after maxRetries ─────────────────────────
	{
		const { provider, attempts } = scripted([[err(500)]]);
		const ev = await collect(withRetry(provider, { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 2 }));
		check("persistent retryable error eventually surfaces", ev.some((e) => e.type === "error"));
		check("gives up after maxRetries (1 initial + 2 retries = 3 attempts)", attempts() === 3);
	}

	// ── content already streamed, THEN error -> cannot retry (no duplication) ──
	{
		const { provider, attempts } = scripted([[{ type: "text", content: "partial" }, err(503)]]);
		const ev = await collect(withRetry(provider, FAST));
		check("content-then-error: partial content is delivered", ev.some((e) => e.type === "text" && e.content === "partial"));
		check("content-then-error: error passed through, NOT retried (1 attempt)", ev.some((e) => e.type === "error") && attempts() === 1);
	}

	// ── tool_call streamed (A2 incremental emission), THEN error -> cannot retry ──
	// A2 (commit 7c299e8) made the provider emit tool_call events incrementally
	// mid-stream instead of batching them at finish_reason. The no-duplicate-after-
	// content invariant must count a tool_call as yielded content: retrying after a
	// tool_call would re-emit it and the engine would execute the tool TWICE. The
	// text-only case above does not pin this surface, a regression that only treats
	// text/done as content would pass it but duplicate tool calls; this catches that.
	{
		const toolCall: CompletionEvent = { type: "tool_call", toolCall: { id: "c0", name: "Read", input: { file_path: "/x" } } };
		const { provider, attempts } = scripted([[toolCall, err(503)]]);
		const ev = await collect(withRetry(provider, FAST));
		const tcs = ev.filter((e) => e.type === "tool_call");
		check("tool_call-then-error: tool_call delivered exactly once (no duplication)", tcs.length === 1 && tcs[0]?.toolCall?.id === "c0");
		check("tool_call-then-error: error passed through, NOT retried (1 attempt)", ev.some((e) => e.type === "error") && attempts() === 1);
	}

	// ── completeSync path: separate retry loop (lines 246-264), never exercised above ──
	// Every test above drives the streaming `complete`. completeSync is what
	// compaction / summary generation call, and it has DISTINCT semantics: no
	// stream-dup risk, so a thrown error is classified by isRetryableThrow and the
	// call is simply repeated. A regression here breaks headless summarization
	// silently. Probe-captured: ECONNRESET throw is retryable, 400 is not.
	{
		const { provider, calls } = syncScripted((c) => {
			if (c < 3) throw Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" });
			return "OK";
		});
		const out = await withRetry(provider, FAST).completeSync(REQ);
		check("completeSync retries a retryable throw then returns the value", out === "OK");
		check("completeSync retried twice before success (3 calls)", calls() === 3);
	}
	{
		// Non-retryable throw (4xx, not 429): rethrown immediately, never re-called.
		const { provider, calls } = syncScripted(() => {
			throw Object.assign(new Error("bad request"), { status: 400 });
		});
		let threw = false;
		try {
			await withRetry(provider, FAST).completeSync(REQ);
		} catch {
			threw = true;
		}
		check("completeSync rethrows a non-retryable throw", threw);
		check("completeSync does NOT retry a non-retryable throw (1 call)", calls() === 1);
	}
	{
		// Persistent retryable throw: gives up after maxRetries and rethrows.
		const { provider, calls } = syncScripted(() => {
			throw Object.assign(new Error("overloaded"), { status: 500 });
		});
		let threw = false;
		try {
			await withRetry(provider, { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 2 }).completeSync(REQ);
		} catch {
			threw = true;
		}
		check("completeSync gives up after maxRetries and rethrows", threw);
		check("completeSync made 1 initial + 2 retries = 3 calls", calls() === 3);
	}

	// ── complete() THROW path (catch block, lines 181-199): all tests above used ──
	// yielded error EVENTS; a generator that THROWS before yielding is a different
	// branch (network reset before first byte). isRetryableThrow classifies it; a
	// clean retryable throw retries, a non-retryable one surfaces as an error event.
	{
		let n = 0;
		const provider = {
			type: "openai",
			model: "test",
			async *complete() {
				const i = n;
				n++;
				if (i === 0) throw new Error("fetch failed");
				yield { type: "text", content: "hi" } as CompletionEvent;
				yield { type: "done", stopReason: "stop" } as CompletionEvent;
			},
			async completeSync() {
				return "";
			},
			async healthCheck() {
				return true;
			},
			async listModels() {
				return ["test"];
			},
		} as unknown as LLMProvider;
		const ev = await collect(withRetry(provider, FAST));
		check("complete() retryable THROW before content is retried then succeeds", ev.some((e) => e.type === "text" && e.content === "hi") && !ev.some((e) => e.type === "error"));
		check("complete() retryable throw retried exactly once (2 attempts)", n === 2);
	}
	{
		let n = 0;
		const provider = {
			type: "openai",
			model: "test",
			// eslint-disable-next-line require-yield
			async *complete() {
				n++;
				throw Object.assign(new Error("unauthorized"), { status: 401 });
			},
			async completeSync() {
				return "";
			},
			async healthCheck() {
				return true;
			},
			async listModels() {
				return ["test"];
			},
		} as unknown as LLMProvider;
		const ev = await collect(withRetry(provider, FAST));
		check("complete() non-retryable THROW surfaces as an error event", ev.some((e) => e.type === "error"));
		check("complete() non-retryable throw is NOT retried (1 attempt)", n === 1);
	}

	// ── explicit `retryable` field OVERRIDES the HTTP status (isRetryableEvent l.67) ──
	// The non-retryable test above used err(400, false), where status AND the flag
	// AGREE, so it never isolated precedence. Pin both crossed cases: a 5xx the
	// provider explicitly marked NON-retryable must NOT retry, and a 4xx it marked
	// retryable MUST. A regression dropping the explicit-field short-circuit (reading
	// status first) would flip both.
	{
		const { provider, attempts } = scripted([[err(503, false)]]);
		const ev = await collect(withRetry(provider, FAST));
		check("explicit retryable=false beats a 5xx status (not retried, 1 attempt)", attempts() === 1 && ev.some((e) => e.type === "error"));
	}
	{
		const { provider, attempts } = scripted([[err(400, true)], [{ type: "text", content: "ok" }, { type: "done", stopReason: "stop" }]]);
		const ev = await collect(withRetry(provider, FAST));
		check("explicit retryable=true beats a 4xx status (retried, 2 attempts)", attempts() === 2 && ev.some((e) => e.type === "text" && e.content === "ok"));
	}

	// ── 429 rate-limit is retryable via the status === 429 equality (isRetryableEvent l.70) ──
	// Every status case above used 503 (>= 500) or 400. 429 is below 500, so it only
	// passes through the explicit `=== 429` clause, not the `>= 500` one. It is the
	// canonical rate-limit retry; a regression dropping the 429 equality would stop
	// retrying the single most common transient API failure.
	{
		const { provider, attempts } = scripted([[err(429)], [{ type: "text", content: "ok" }, { type: "done", stopReason: "stop" }]]);
		const ev = await collect(withRetry(provider, FAST));
		check("a 429 rate-limit error is retried (status === 429 branch) then succeeds", attempts() === 2 && ev.some((e) => e.type === "text" && e.content === "ok"));
	}

	// ── an aborted signal halts the retry loop (abort honoring during backoff, l.232) ──
	// After a retryable failure the decorator sleeps, then re-checks request.signal: a
	// signal already aborted means the caller gave up, so it emits the error and stops
	// instead of burning the remaining retries. No test above passed a signal at all.
	{
		const { provider, attempts } = scripted([[err(503)]]);
		const ac = new AbortController();
		ac.abort();
		const out: CompletionEvent[] = [];
		for await (const e of withRetry(provider, FAST).complete({ ...REQ, signal: ac.signal })) out.push(e);
		check("a pre-aborted signal constructs no provider attempt", attempts() === 0 && out.some((e) => e.type === "error"));
	}

	// ── completeSync with a NON-OBJECT throw: isRetryableThrow's string branch (l.84-85) ──
	// Every throw above was an Error object (status / message fields). A raw string (or
	// any non-object) takes the `typeof err !== "object"` branch and is classified by
	// RETRYABLE_MSG.test(String(err)): a matching message retries, a non-matching one
	// rethrows at once.
	{
		let n = 0;
		const provider = { type: "openai", model: "test", async *complete() {}, async completeSync() { n++; if (n < 2) throw "socket hang up"; return "OK"; }, async healthCheck() { return true; }, async listModels() { return ["test"]; } } as unknown as LLMProvider;
		const out = await withRetry(provider, FAST).completeSync(REQ);
		check("completeSync retries a non-object throw whose text matches (string branch)", out === "OK" && n === 2);
	}
	{
		let n = 0;
		const provider = { type: "openai", model: "test", async *complete() {}, async completeSync() { n++; throw "totally-fatal"; }, async healthCheck() { return true; }, async listModels() { return ["test"]; } } as unknown as LLMProvider;
		let threw = false;
		try { await withRetry(provider, FAST).completeSync(REQ); } catch { threw = true; }
		check("completeSync rethrows a non-object throw whose text does not match (1 call)", threw && n === 1);
	}

	// ── status-less 429 / Too Many Requests messages (no numeric status) ───────
	// Providers (gateways, some SDK errors) surface 429 as a bare message without
	// a `status` field. The message branch of isRetryableThrow must treat these as
	// retryable rate-limits, matching the health layer's classifyFailure.
	{
		let n = 0;
		const provider = { type: "openai", model: "test", async *complete() {}, async completeSync() { n++; if (n < 2) throw new Error("429 no status"); return "OK"; }, async healthCheck() { return true; }, async listModels() { return ["test"]; } } as unknown as LLMProvider;
		const out = await withRetry(provider, FAST).completeSync(REQ);
		check("completeSync retries a status-less 429 message (no status field)", out === "OK" && n === 2);
	}
	{
		let n = 0;
		const provider = { type: "openai", model: "test", async *complete() {}, async completeSync() { n++; if (n < 2) throw new Error("Too Many Requests"); return "OK"; }, async healthCheck() { return true; }, async listModels() { return ["test"]; } } as unknown as LLMProvider;
		const out = await withRetry(provider, FAST).completeSync(REQ);
		check("completeSync retries a status-less Too Many Requests message", out === "OK" && n === 2);
	}

	console.error(`\nsmoke-retry: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
