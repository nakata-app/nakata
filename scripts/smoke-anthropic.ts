#!/usr/bin/env bun
// Smoke test for src/provider/anthropic.ts: the hand-rolled Anthropic Messages-API
// SSE parser plus its request-side message mapping. This is the riskiest parsing
// surface in the provider layer and had no output-parse coverage before (smoke-provider
// only asserted the request body for the thinking block; smoke-dogfood-wave2 captures
// the body then aborts before any SSE arrives; smoke-vision-map covers only the image
// mapping). Hermetic: globalThis.fetch is stubbed to stream fabricated SSE bytes, so
// no network / no API key. Pins: chunk -> CompletionEvent mapping across the full event
// switch (message_start usage, content_block_start/delta/stop for text+thinking+tool_use,
// message_delta stop_reason+usage, message_stop -> done), mid-line SSE buffering,
// keep-alive / [DONE] / non-data line skipping, stream-error and HTTP-error classification,
// host-based auth headers, completeSync, and toAnthropicMessages (system fold, empty
// assistant, tool_result coalescing).

import { AnthropicProvider, toAnthropicMessages } from "../src/provider/anthropic.ts";
import { sanitizeToolPairing } from "../src/provider/message-sanitize.ts";
import type { CompletionEvent, CompletionRequest, ProviderType } from "../src/types/core.ts";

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

// A Response-like object that streams the given string chunks as SSE bytes. A reader
// hands back one chunk per read() so a `data:` line split across chunks exercises the
// mid-line buffering. ok:false models an HTTP error (no body, status + retry-after).
interface StubOpts { ok?: boolean; status?: number; retryAfter?: string; bodyText?: string }
function sseResponse(chunks: string[], opts: StubOpts = {}): unknown {
	const enc = new TextEncoder();
	let i = 0;
	return {
		ok: opts.ok ?? true,
		status: opts.status ?? 200,
		body:
			opts.ok === false
				? null
				: {
						getReader() {
							return {
								async read() {
									if (i < chunks.length) return { done: false, value: enc.encode(chunks[i++]) };
									return { done: true, value: undefined };
								},
							};
						},
					},
		headers: { get: (k: string) => (k.toLowerCase() === "retry-after" ? (opts.retryAfter ?? null) : null) },
		text: async () => opts.bodyText ?? "",
	};
}

// Encode one SSE data event the way the Anthropic stream sends it.
const sse = (o: unknown): string => `data: ${JSON.stringify(o)}\n\n`;

function mkProvider(respFactory: () => unknown, type: ProviderType = "anthropic", baseUrl = "https://api.anthropic.com"): AnthropicProvider {
	const p = new AnthropicProvider({ type, apiKey: "sk-ant", baseUrl, model: "claude-x" }, ["claude-x"]);
	(globalThis as unknown as { fetch: unknown }).fetch = async () => respFactory();
	return p;
}

async function collect(p: AnthropicProvider): Promise<CompletionEvent[]> {
	const req: CompletionRequest = { model: "claude-x", systemPrompt: "s", messages: [], tools: [], maxTokens: 100 };
	const out: CompletionEvent[] = [];
	for await (const e of p.complete(req)) out.push(e);
	return out;
}

async function main(): Promise<void> {
	const origFetch = globalThis.fetch;
	try {
		// ── full turn: text deltas + a tool call assembled across input_json_delta ──
		{
			const ev = await collect(
				mkProvider(() =>
					sseResponse([
						sse({ type: "message_start", message: { usage: { input_tokens: 11 } } }),
						sse({ type: "content_block_start", index: 0, content_block: { type: "text" } }),
						sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } }),
						sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } }),
						sse({ type: "content_block_stop", index: 0 }),
						sse({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tu_1", name: "Read" } }),
						sse({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"file_pa' } }),
						sse({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: 'th":"a.ts"}' } }),
						sse({ type: "content_block_stop", index: 1 }),
						sse({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 22 } }),
						sse({ type: "message_stop" }),
					]),
				),
			);
			const text = ev.filter((e) => e.type === "text").map((e) => e.content).join("");
			const tc = ev.find((e) => e.type === "tool_call");
			const done = ev.find((e) => e.type === "done");
			check("text deltas concatenate", text === "Hello");
			check("tool_use block emits one tool_call at content_block_stop", ev.filter((e) => e.type === "tool_call").length === 1);
			check("tool_call carries id and name from content_block_start", tc?.toolCall?.id === "tu_1" && tc?.toolCall?.name === "Read");
			check("tool_call input assembled across input_json_delta fragments", (tc?.toolCall?.input as { file_path?: string })?.file_path === "a.ts");
			check("message_delta stop_reason reaches done", done?.stopReason === "tool_use");
			check("usage: input from message_start, output from message_delta", done?.usage?.input === 11 && done?.usage?.output === 22);
		}

		// ── cached input folds into the reported input (true prompt size) ───────────
		{
			const ev = await collect(
				mkProvider(() =>
					sseResponse([
						sse({
							type: "message_start",
							message: {
								usage: {
									input_tokens: 1200,
									cache_read_input_tokens: 70000,
									cache_creation_input_tokens: 800,
								},
							},
						}),
						sse({ type: "content_block_start", index: 0, content_block: { type: "text" } }),
						sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }),
						sse({ type: "content_block_stop", index: 0 }),
						sse({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } }),
						sse({ type: "message_stop" }),
					]),
				),
			);
			const done = ev.find((e) => e.type === "done");
			// input must reflect the full prompt: uncached + cache_read + cache_creation.
			check("cached tokens fold into reported input (true context size)", done?.usage?.input === 1200 + 70000 + 800);
			check("cache_read surfaces as cacheHit", done?.usage?.cacheHit === 70000);
			check("cache_creation surfaces as cacheMiss", done?.usage?.cacheMiss === 800);
		}

		// ── message_start with no cache fields leaves input unchanged (no regression) ─
		{
			const ev = await collect(
				mkProvider(() =>
					sseResponse([
						sse({ type: "message_start", message: { usage: { input_tokens: 11 } } }),
						sse({ type: "content_block_start", index: 0, content_block: { type: "text" } }),
						sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }),
						sse({ type: "content_block_stop", index: 0 }),
						sse({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }),
						sse({ type: "message_stop" }),
					]),
				),
			);
			const done = ev.find((e) => e.type === "done");
			check("no cache fields: input stays input_tokens (MiniMax/uncached path)", done?.usage?.input === 11);
			check("no cache fields: cacheHit/cacheMiss are zero", done?.usage?.cacheHit === 0 && done?.usage?.cacheMiss === 0);
		}

		// ── thinking_delta routes to a thinking event ───────────────────────────────
		{
			const ev = await collect(
				mkProvider(() =>
					sseResponse([
						sse({ type: "content_block_start", index: 0, content_block: { type: "thinking" } }),
						sse({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "ponder" } }),
						sse({ type: "message_stop" }),
					]),
				),
			);
			const think = ev.filter((e) => e.type === "thinking").map((e) => e.content).join("");
			check("thinking_delta maps to a thinking event", think === "ponder");
			check("message_stop still emits done after a thinking block", ev.some((e) => e.type === "done"));
		}

		// ── a data: line split across read() chunks is buffered, not dropped ────────
		{
			const line = sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "SPLIT" } });
			const mid = Math.floor(line.length / 2);
			const ev = await collect(mkProvider(() => sseResponse([line.slice(0, mid), line.slice(mid) + sse({ type: "message_stop" })])));
			const text = ev.filter((e) => e.type === "text").map((e) => e.content).join("");
			check("an SSE line split across chunks is reassembled (drainLines buffer)", text === "SPLIT");
		}

		// ── keep-alive / [DONE] / non-data lines are skipped without crashing ───────
		{
			const ev = await collect(
				mkProvider(() =>
					sseResponse([
						"event: ping\n",
						"data: not-json-keepalive\n\n",
						"data: [DONE]\n\n",
						sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }),
						sse({ type: "message_stop" }),
					]),
				),
			);
			const text = ev.filter((e) => e.type === "text").map((e) => e.content).join("");
			check("non-JSON keep-alive, [DONE], and non-data lines are skipped", text === "ok" && ev.filter((e) => e.type === "error").length === 0);
		}

		// ── a stream-level error event maps to a retryable error ────────────────────
		{
			const ev = await collect(mkProvider(() => sseResponse([sse({ type: "error", error: { message: "overloaded" } })])));
			const err = ev.find((e) => e.type === "error");
			check("an in-stream error event surfaces its message", err?.error === "overloaded");
			check("an in-stream error event is retryable", err?.retryable === true);
		}

		// ── HTTP error before the stream: status + classification + Retry-After ─────
		{
			const ev = await collect(mkProvider(() => sseResponse([], { ok: false, status: 429, retryAfter: "3", bodyText: "rate" })));
			const err = ev.find((e) => e.type === "error");
			check("HTTP 429 carries the status and is retryable", err?.status === 429 && err?.retryable === true);
			check("HTTP 429 Retry-After seconds convert to ms", err?.retryAfterMs === 3000);
			check("HTTP error message includes the status code", (err?.error ?? "").includes("429"));
		}
		{
			const ev = await collect(mkProvider(() => sseResponse([], { ok: false, status: 400, bodyText: "bad" })));
			const err = ev.find((e) => e.type === "error");
			check("HTTP 4xx carries the status and is NOT retryable", err?.status === 400 && err?.retryable === false);
		}

		// ── a thrown fetch (network failure) maps to a retryable error ──────────────
		{
			const p = new AnthropicProvider({ type: "anthropic", apiKey: "k", baseUrl: "https://api.anthropic.com", model: "claude-x" });
			(globalThis as unknown as { fetch: unknown }).fetch = async () => {
				throw new Error("ECONNRESET");
			};
			const ev = await collect(p);
			const err = ev.find((e) => e.type === "error");
			check("a thrown fetch surfaces its message and is retryable", err?.error === "ECONNRESET" && err?.retryable === true);
		}

		// ── finalizeToolCall: a tool_use that streamed NO json -> {} (clean) ────────
		//    The empty-json arm is the intended degrade (the model opened a tool block
		//    but sent no args). The valid-object arm is covered by the full turn above.
		{
			const ev = await collect(
				mkProvider(() =>
					sseResponse([
						sse({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t", name: "X" } }),
						sse({ type: "content_block_stop", index: 0 }),
						sse({ type: "message_stop" }),
					]),
				),
			);
			const tc = ev.find((e) => e.type === "tool_call");
			check("a tool_use with no streamed json finalizes to {}", tc !== undefined && Object.keys(tc.toolCall?.input ?? { x: 1 }).length === 0);
		}

		// ── done is emitted when only usage arrived (no message_stop, no stop_reason) ──
		{
			const ev = await collect(mkProvider(() => sseResponse([sse({ type: "message_delta", delta: {}, usage: { output_tokens: 7 } })])));
			const done = ev.find((e) => e.type === "done");
			check("usage without message_stop still emits done", done !== undefined && done.usage?.output === 7);
		}

		// ── host-based auth headers: x-api-key for Anthropic, Bearer for others ──────
		{
			const pA = new AnthropicProvider({ type: "anthropic", apiKey: "KA", baseUrl: "https://api.anthropic.com", model: "c" });
			const pM = new AnthropicProvider({ type: "minimax", apiKey: "KM", baseUrl: "https://api.minimax.io/anthropic", model: "m" });
			const hA = (pA as unknown as { headers(): Record<string, string> }).headers();
			const hM = (pM as unknown as { headers(): Record<string, string> }).headers();
			check("Anthropic host authenticates with x-api-key (no Bearer)", hA["x-api-key"] === "KA" && hA.authorization === undefined);
			check("a compatible host authenticates with Bearer (no x-api-key)", hM.authorization === "Bearer KM" && hM["x-api-key"] === undefined);
		}

		// ── completeSync: joins text events, re-throws a stream error ───────────────
		{
			const s = await mkProvider(() =>
				sseResponse([
					sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Sum" } }),
					sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "mary" } }),
					sse({ type: "message_stop" }),
				]),
			).completeSync({ model: "claude-x", systemPrompt: "s", messages: [], tools: [], maxTokens: 100 });
			check("completeSync concatenates text events", s === "Summary");

			let threw = "";
			try {
				await mkProvider(() => sseResponse([sse({ type: "error", error: { message: "boom" } })])).completeSync({ model: "claude-x", systemPrompt: "s", messages: [], tools: [], maxTokens: 100 });
			} catch (e) {
				threw = (e as Error).message;
			}
			check("completeSync re-throws a stream error (never returns silently)", threw === "boom");
		}
	} finally {
		(globalThis as unknown as { fetch: unknown }).fetch = origFetch;
	}

	// ── toAnthropicMessages: wire-mapping branches (no network) ──────────────────
	{
		type Block = { type: string; text?: string; tool_use_id?: string; is_error?: boolean; input?: unknown; name?: string; id?: string };
		type Msg = { role: string; content: string | Block[] };

		// system has no inline role -> folded into a user turn so it is not dropped.
		const sys = toAnthropicMessages([{ type: "system", content: "sys instr" }]) as Msg[];
		check("a system message is folded into a user turn", sys[0].role === "user" && sys[0].content === "sys instr");

		// an assistant turn with neither text nor tool calls -> a single empty-text block
		// (Anthropic rejects an empty assistant turn).
		const empty = toAnthropicMessages([{ type: "assistant", content: "" }]) as Msg[];
		check("an empty assistant turn becomes a single empty-text block", Array.isArray(empty[0].content) && empty[0].content.length === 1 && (empty[0].content as Block[])[0].text === "");

		// consecutive tool_results (parallel calls in one turn) coalesce into ONE user
		// message; Anthropic rejects a user turn split in two.
		const coalesced = toAnthropicMessages([
			{ type: "tool_result", toolCallId: "a", toolName: "Read", content: "r1" },
			{ type: "tool_result", toolCallId: "b", toolName: "Glob", content: "r2", isError: true },
		]) as Msg[];
		check("consecutive tool_results coalesce into one user message", coalesced.length === 1 && Array.isArray(coalesced[0].content) && (coalesced[0].content as Block[]).length === 2);
		check("a tool_result error sets is_error on its block", (coalesced[0].content as Block[])[1].is_error === true);

		// a tool_result that does NOT follow another tool_result starts its own user msg.
		const noCoalesce = toAnthropicMessages([
			{ type: "user", content: "hello" },
			{ type: "tool_result", toolCallId: "a", toolName: "Read", content: "r1" },
		]) as Msg[];
		check("a tool_result after a plain user turn is NOT coalesced", noCoalesce.length === 2 && Array.isArray(noCoalesce[1].content));
	}

	// ── orphan tool_result must be sanitized BEFORE the Anthropic conversion too, or
	//    Anthropic rejects the request the same way OpenAI 400s. The provider applies
	//    sanitizeToolPairing(request.messages); this pins that the orphan never reaches
	//    toAnthropicMessages as a dangling tool_result block.
	{
		type AMsg = ReturnType<typeof toAnthropicMessages>[number];
		const orphan = [
			{ type: "assistant", content: "text only" },
			{ type: "user", content: "go" },
			{ type: "tool_result", toolCallId: "orphan", toolName: "WebSearch", content: "res" },
			{ type: "assistant", content: "answer" },
		] as Parameters<typeof sanitizeToolPairing>[0];
		const wire = toAnthropicMessages(sanitizeToolPairing(orphan)) as AMsg[];
		const hasOrphanToolResult = wire.some(
			(m) => Array.isArray(m.content) && m.content.some((b) => (b as { type?: string }).type === "tool_result"),
		);
		check("anthropic: orphan tool_result dropped before conversion (no dangling tool_result block)", !hasOrphanToolResult);
	}

	console.error(`\nsmoke-anthropic: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

await main();
