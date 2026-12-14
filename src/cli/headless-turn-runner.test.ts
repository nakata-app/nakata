import { describe, expect, test } from "bun:test";
import type { EngineEvent } from "../agent/engine.ts";
import { runHeadlessTracedStream } from "./headless-turn-runner.ts";

async function* makeEvents(items: EngineEvent[]): AsyncGenerator<EngineEvent> {
	for (const item of items) yield item;
}

describe("runHeadlessTracedStream", () => {
	test("counts turns, settles background tasks, restores ctx.signal, disarms gate, and runs SessionEnd", async () => {
		const baseSignal = new AbortController().signal;
		const overrideSignal = new AbortController().signal;
		const ctx: { signal?: AbortSignal } = { signal: overrideSignal };
		const stderr: string[] = [];
		const hookCalls: Array<{ event: string; payload: unknown }> = [];
		let gateCleared = 0;
		let bgDone = false;
		const bgTask = Bun.sleep(5).then(() => {
			bgDone = true;
		});

		const res = await runHeadlessTracedStream({
			events: makeEvents([
				{ type: "turn_started", turn: 1 } as never,
				{ type: "turn_started", turn: 2 } as never,
			]),
			outputFormat: "text",
			toolOutputWriter: null,
			sessionId: "s-1",
			sessionPath: "/tmp/s-1.jsonl",
			jsonSchema: null,
			providerType: "anthropic",
			model: "claude-sonnet-4-5",
			ctx,
			baseCtxSignal: baseSignal,
			toolDeadlineTimer: setTimeout(() => {}, 60_000),
			streamInput: null,
			trackedBackgroundTasks: new Set([bgTask]),
			hooks: {
				hasAnyHooks: true,
				run: (async (event: string, payload: unknown) => {
					hookCalls.push({ event, payload });
					return { blocked: false, stop: false };
				}) as never,
			},
			writeStderr: (c) => stderr.push(c),
			streamFn: async (events) => {
				for await (const _ev of events) {
					/* drain */
				}
				return { exitCode: 0, stopReason: "end_turn" };
			},
			clearAuthorityGate: () => {
				gateCleared += 1;
			},
		});

		expect(res.exitCode).toBe(0);
		expect(res.currentRunTurns).toBe(2);
		expect(ctx.signal).toBe(baseSignal);
		expect(gateCleared).toBe(1);
		expect(bgDone).toBe(true);
		expect(stderr.join("")).toContain("[session] /tmp/s-1.jsonl");
		expect(hookCalls).toEqual([{ event: "SessionEnd", payload: { reason: "done" } }]);
	});

	test("catches stream throws, builds JSON error result, resets streamInput, and skips SessionEnd in stream mode", async () => {
		const ctx: { signal?: AbortSignal } = {};
		const stderr: string[] = [];
		let runningFlag = true;
		let acked = 0;
		let hookRan = false;

		const res = await runHeadlessTracedStream({
			events: makeEvents([]),
			outputFormat: "json",
			toolOutputWriter: null,
			sessionId: "s-err",
			sessionPath: "/tmp/s-err.jsonl",
			jsonSchema: null,
			providerType: "anthropic",
			model: "claude-sonnet-4-5",
			ctx,
			baseCtxSignal: undefined,
			toolDeadlineTimer: null,
			streamInput: {
				setRunning: (v: boolean) => {
					runningFlag = v;
				},
				steering: {
					acknowledge: () => {
						acked += 1;
					},
				} as never,
			},
			trackedBackgroundTasks: new Set(),
			hooks: {
				hasAnyHooks: true,
				run: (async () => {
					hookRan = true;
					return { blocked: false, stop: false };
				}) as never,
			},
			writeStderr: (c) => stderr.push(c),
			streamFn: async () => {
				throw new Error("disk full");
			},
			clearAuthorityGate: () => {},
		});

		expect(res.exitCode).toBe(1);
		expect(res.streamResult.error).toBe("disk full");
		expect(res.streamResult.jsonResult).toEqual({
			subtype: "error",
			isError: true,
			result: "disk full",
		});
		expect(runningFlag).toBe(false);
		expect(acked).toBe(1);
		expect(hookRan).toBe(false);
		expect(stderr.join("")).toContain("[error] disk full");
	});
});
