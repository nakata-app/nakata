#!/usr/bin/env bun
// Smoke test: soft steering (engine.ts drainPendingUserMessages). A message the
// user queues WHILE the agent is working must be folded into the conversation at
// a safe boundary WITHOUT aborting the turn, so no tool work is thrown away and
// the model answers it on the next provider call. Edge-case first: the queue is
// drained (not re-read forever), an empty/whitespace message is ignored, a
// throwing drain source never crashes the loop, and with NO source the engine is
// byte-for-byte the legacy path.
import { type EngineEvent, runAgent } from "../src/agent/engine.ts";
import type { LLMProvider } from "../src/provider/provider.ts";
import type {
	CompletionEvent,
	CompletionRequest,
	ConversationMessage,
} from "../src/types/core.ts";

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

// A provider that records every conversation it is asked to complete, so the
// test can assert WHEN a steered message became visible. Turn 1 makes a tool
// call (so the loop continues); turn 2+ just finishes.
function recordingProvider(seenPerCall: ConversationMessage[][]): LLMProvider {
	let call = 0;
	return {
		type: "openai" as const,
		model: "fake",
		async *complete(req: CompletionRequest): AsyncGenerator<CompletionEvent> {
			seenPerCall.push(req.messages.map((m) => ({ ...m })));
			call++;
			if (call === 1) {
				yield { type: "tool_call", toolCall: { id: "t1", name: "noop", input: {} } };
				yield { type: "done", stopReason: "tool_use", usage: { input: 5, output: 5, cacheHit: 0, cacheMiss: 0 } };
				return;
			}
			yield { type: "text", content: "final answer" };
			yield { type: "done", stopReason: "stop", usage: { input: 5, output: 5, cacheHit: 0, cacheMiss: 0 } };
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["fake"]; },
	};
}

async function drive(
	opts: Partial<Parameters<typeof runAgent>[0]> & { drainPendingUserMessages?: () => string[] },
	seen: ConversationMessage[][],
): Promise<EngineEvent[]> {
	const events: EngineEvent[] = [];
	for await (const ev of runAgent({
		provider: recordingProvider(seen),
		systemPrompt: "s",
		model: "fake",
		maxTokens: 100,
		tools: [],
		executeTool: async () => ({ content: "ok" }),
		messages: [{ type: "user", content: "start the work" }],
		...opts,
	})) {
		events.push(ev);
	}
	return events;
}

async function main(): Promise<void> {
	// ── a queued message interrupts only the provider stream, not the run ───────
	{
		const seen: ConversationMessage[][] = [];
		const queued: string[] = [];
		let steeringController = new AbortController();
		let providerCalls = 0;
		const startedAt = Date.now();
		const provider: LLMProvider = {
			type: "openai" as const,
			model: "fake",
			async *complete(req: CompletionRequest): AsyncGenerator<CompletionEvent> {
				seen.push(req.messages.map((m) => ({ ...m })));
				providerCalls++;
				if (providerCalls === 1) {
					yield { type: "text", content: "partial" };
					await new Promise<void>((resolve) => {
						const timer = setTimeout(resolve, 500);
						if (req.signal?.aborted) {
							clearTimeout(timer);
							resolve();
						} else
							req.signal?.addEventListener(
								"abort",
								() => {
									clearTimeout(timer);
									resolve();
								},
								{ once: true },
							);
					});
					yield { type: "error", error: "Request was aborted." };
					return;
				}
				if (
					req.messages.some(
						(m) =>
							m.type === "assistant" &&
							m.content === "" &&
							!m.toolCalls?.length,
					)
				) {
					yield {
						type: "error",
						error:
							"400 invalid assistant message: content or tool calls must be set",
					};
					return;
				}
				yield { type: "text", content: "redirected" };
				yield {
					type: "done",
					stopReason: "stop",
					usage: { input: 5, output: 5, cacheHit: 0, cacheMiss: 0 },
				};
			},
			async completeSync() { return ""; },
			async healthCheck() { return true; },
			async listModels() { return ["fake"]; },
		};
		const events: EngineEvent[] = [];
		const run = runAgent({
			provider,
			systemPrompt: "s",
			model: "fake",
			maxTokens: 100,
			tools: [],
			executeTool: async () => ({ content: "ok" }),
			messages: [{ type: "user", content: "start" }],
			drainPendingUserMessages: () => queued.splice(0),
			steering: {
				signal: () => steeringController.signal,
				acknowledge: () => {
					if (steeringController.signal.aborted)
						steeringController = new AbortController();
				},
			},
		});
		for await (const ev of run) {
			events.push(ev);
			if (ev.type === "text" && ev.content === "partial") {
				queued.push("change direction now");
				steeringController.abort();
			}
		}
		check(
			"queued steering preempts a still-streaming provider response",
			providerCalls === 2 && Date.now() - startedAt < 300,
		);
		check(
			"the immediate next provider call sees the queued message",
			seen[1]?.some(
				(m) => m.type === "user" && m.content === "change direction now",
			) === true,
		);
		check(
			"provider steering preserves partial output and finishes without an abort error",
			events.some((e) => e.type === "text" && e.content === "partial") &&
				events.some((e) => e.type === "text" && e.content === "redirected") &&
				!events.some((e) => e.type === "error"),
		);
	}

	// ── steering before the first output must not create an empty assistant ──
	{
		const seen: ConversationMessage[][] = [];
		const queued: string[] = [];
		let steeringController = new AbortController();
		let providerCalls = 0;
		const provider: LLMProvider = {
			type: "openai" as const,
			model: "fake",
			async *complete(req: CompletionRequest): AsyncGenerator<CompletionEvent> {
				seen.push(req.messages.map((m) => ({ ...m })));
				providerCalls++;
				if (providerCalls === 1) {
					await new Promise<void>((resolve) => {
						const interrupt = () => {
							queued.push("redirect before first token");
							steeringController.abort();
						};
						req.signal?.addEventListener("abort", () => resolve(), {
							once: true,
						});
						queueMicrotask(interrupt);
					});
					yield { type: "error", error: "Request was aborted." };
					return;
				}
				if (
					req.messages.some(
						(m) =>
							m.type === "assistant" &&
							m.content === "" &&
							!m.toolCalls?.length,
					)
				) {
					yield {
						type: "error",
						error:
							"400 invalid assistant message: content or tool calls must be set",
					};
					return;
				}
				yield { type: "text", content: "redirected" };
				yield {
					type: "done",
					stopReason: "stop",
					usage: { input: 5, output: 5, cacheHit: 0, cacheMiss: 0 },
				};
			},
			async completeSync() {
				return "";
			},
			async healthCheck() {
				return true;
			},
			async listModels() {
				return ["fake"];
			},
		};
		const events: EngineEvent[] = [];
		for await (const ev of runAgent({
			provider,
			systemPrompt: "s",
			model: "fake",
			maxTokens: 100,
			tools: [],
			executeTool: async () => ({ content: "ok" }),
			messages: [{ type: "user", content: "start" }],
			drainPendingUserMessages: () => queued.splice(0),
			steering: {
				signal: () => steeringController.signal,
				acknowledge: () => {
					if (steeringController.signal.aborted)
						steeringController = new AbortController();
				},
			},
		})) {
			events.push(ev);
		}
		check(
			"zero-output steering does not send an empty assistant message",
			!seen[1]?.some(
				(m) =>
					m.type === "assistant" &&
					m.content.trim() === "" &&
					!m.toolCalls?.length,
			),
		);
		check(
			"zero-output steering continues with the queued instruction",
			events.some(
				(e) =>
					e.type === "steered" && e.content === "redirect before first token",
			) &&
				events.some((e) => e.type === "done") &&
				!events.some((e) => e.type === "error"),
		);
	}

	// ── a queued message is folded in and the model sees it on the NEXT call ────
	{
		const seen: ConversationMessage[][] = [];
		let handed = false;
		const events = await drive(
			{
				drainPendingUserMessages: () => {
					// Simulate the user typing DURING turn 1's tool work: the message only
					// exists after the 1st provider call has already been made (seen.length
					// >= 1), and is handed over exactly once.
					if (handed || seen.length < 1) return [];
					handed = true;
					return ["actually, also do X"];
				},
			},
			seen,
		);
		const steered = events.filter((e) => e.type === "steered");
		check("a steered event is emitted for the queued message", steered.length === 1 && steered[0].content === "actually, also do X");
		// The 2nd provider call must contain the steered message as a user turn.
		const secondCall = seen[1] ?? [];
		check("2nd provider call includes the steered user message", secondCall.some((m) => m.type === "user" && m.content === "actually, also do X"));
		// The 1st call must NOT have seen it (it was queued AFTER that call started).
		const firstCall = seen[0] ?? [];
		check("1st provider call did NOT include it (folded at the boundary, not retroactively)", !firstCall.some((m) => m.content === "actually, also do X"));
		const boundary = events.find((e) => e.type === "usage");
		check(
			"provider boundary exposes live context tokens before the whole run finishes",
			boundary?.contextTokens === 5 && boundary.usage?.input === 5,
		);
		check("the run still reaches done (not aborted)", events.some((e) => e.type === "done"));
	}

	// ── queue is drained once, not re-read forever (no infinite loop) ───────────
	{
		const seen: ConversationMessage[][] = [];
		let calls = 0;
		const events = await drive(
			{
				drainPendingUserMessages: () => {
					calls++;
					return calls === 1 ? ["one shot"] : [];
				},
			},
			seen,
		);
		check("drain source is consulted, message delivered once", events.filter((e) => e.type === "steered").length === 1);
		check("loop terminates with done, not max-turns", events.some((e) => e.type === "done") && !events.some((e) => e.type === "error"));
	}

	// ── empty / whitespace queued messages are ignored ──────────────────────────
	{
		const seen: ConversationMessage[][] = [];
		let handed = false;
		const events = await drive(
			{
				drainPendingUserMessages: () => {
					if (handed) return [];
					handed = true;
					return ["   ", "", "\n\t"];
				},
			},
			seen,
		);
		check("whitespace-only queued messages produce no steered event", events.filter((e) => e.type === "steered").length === 0);
		check("run finishes cleanly despite the empty queue", events.some((e) => e.type === "done"));
	}

	// ── a throwing drain source never crashes the loop ──────────────────────────
	{
		const seen: ConversationMessage[][] = [];
		const events = await drive(
			{
				drainPendingUserMessages: () => {
					throw new Error("queue read failed");
				},
			},
			seen,
		);
		check("throwing drain source is swallowed, run still completes", events.some((e) => e.type === "done"));
		check("no steered event from a broken source", events.filter((e) => e.type === "steered").length === 0);
	}

	// ── NO drain source = legacy path (no steered events at all) ────────────────
	{
		const seen: ConversationMessage[][] = [];
		const events = await drive({}, seen);
		check("without a drain source, zero steered events", events.filter((e) => e.type === "steered").length === 0);
		check("legacy run completes with done", events.some((e) => e.type === "done"));
	}

	console.error(`\nsmoke-steering: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
