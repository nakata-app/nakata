import { describe, expect, test } from "bun:test";
import type { ZeusProgressEvent } from "../director/zeus.ts";
import {
	createEngineEventHandler,
	type LoraPendingTurn,
	type TurnClosedFacts,
} from "./engine-event-bridge.ts";

function makeBridgeHarness() {
	let loraPending: LoraPendingTurn | null = null;
	let turnClosed: TurnClosedFacts | null = null;
	let turnErrored = false;
	let completionVerdict = "";
	let keepaliveArms = 0;
	let cacheInvalidations = 0;
	let scheduledClears = 0;
	let renders = 0;
	const overlayCalls: unknown[] = [];
	const zeusEvents: ZeusProgressEvent[] = [];
	const turnEvents: unknown[] = [];
	const runningToolIds = new Set<string>();
	const suppressedEngineSystems = new Map<string, number>();

	const handler = createEngineEventHandler({
		getLoraPending: () => loraPending,
		toolOverlayCtl: {
			upsertTool: (id, name, preview) => overlayCalls.push(["upsert", id, name, preview]),
			appendOutput: (id, chunk) => overlayCalls.push(["output", id, chunk]),
			finishTool: (id, isError) => overlayCalls.push(["finish", id, isError]),
			scheduleClear: () => {
				scheduledClears += 1;
			},
		},
		emitZeusProgress: (ev) => zeusEvents.push(ev),
		invalidateAutocompleteCache: () => {
			cacheInvalidations += 1;
		},
		turnState: {
			apply: (ev) => {
				turnEvents.push(ev);
				return 0;
			},
		},
		runningToolIds,
		armCacheKeepalive: () => {
			keepaliveArms += 1;
		},
		formatToolDiff: (name) => (name === "Edit" ? "@@ diff @@" : undefined),
		suppressedEngineSystems,
		setTurnClosed: (facts) => {
			turnClosed = facts;
		},
		setTurnErrored: (v) => {
			turnErrored = v;
		},
		setCompletionVerdict: (v) => {
			completionVerdict = v;
		},
		requestRender: () => {
			renders += 1;
		},
	});

	return {
		handler,
		state: {
			set loraPending(v: LoraPendingTurn | null) {
				loraPending = v;
			},
			get turnClosed() {
				return turnClosed;
			},
			get turnErrored() {
				return turnErrored;
			},
			get completionVerdict() {
				return completionVerdict;
			},
			get keepaliveArms() {
				return keepaliveArms;
			},
			get cacheInvalidations() {
				return cacheInvalidations;
			},
			get scheduledClears() {
				return scheduledClears;
			},
			get renders() {
				return renders;
			},
			overlayCalls,
			zeusEvents,
			turnEvents,
			runningToolIds,
			suppressedEngineSystems,
		},
	};
}

describe("createEngineEventHandler", () => {
	test("tracks tool_call, tool_output, tool_result, diff formatting, and keepalive arming", () => {
		const { handler, state } = makeBridgeHarness();

		handler({
			type: "tool_call",
			toolCall: { id: "t1", name: "Edit", input: { file_path: "a.ts" } },
		} as never);
		expect(state.runningToolIds.size).toBe(1);
		expect(state.keepaliveArms).toBe(1);
		expect(state.overlayCalls[0]).toEqual(["upsert", "t1", "Edit", "a.ts"]);
		expect(state.turnEvents[0]).toMatchObject({ type: "tool_start", diff: "@@ diff @@" });

		handler({
			type: "tool_output",
			toolOutput: { toolCallId: "t1", chunk: "line1\n" },
		} as never);
		expect(state.overlayCalls[1]).toEqual(["output", "t1", "line1\n"]);

		handler({
			type: "tool_result",
			toolResult: { toolCallId: "t1", toolName: "Edit", content: "ok", isError: false },
		} as never);
		expect(state.runningToolIds.size).toBe(0);
		expect(state.cacheInvalidations).toBe(1);
		expect(state.overlayCalls[2]).toEqual(["finish", "t1", false]);
	});

	test("supersedes prior error on done, formats single-line completionVerdict, and tracks LoRA spoken text", () => {
		const { handler, state } = makeBridgeHarness();
		const lora: LoraPendingTurn = { spoken: "", error: null, resolve: () => {} };
		state.loraPending = lora;

		handler({ type: "text", content: "Hello " } as never);
		handler({ type: "text", content: "world" } as never);
		expect(lora.spoken).toBe("Hello world");

		handler({ type: "error", error: "transient 429" } as never);
		expect(state.turnErrored).toBe(true);
		expect(state.scheduledClears).toBe(1);
		expect(lora.error).toBe("transient 429");

		handler({
			type: "done",
			outcome: "completed",
			usage: { input: 100, output: 50 },
			completionMessage: "Line one\nLine two",
		} as never);
		expect(state.turnErrored).toBe(false);
		expect(state.turnClosed).toEqual({ outcome: "completed", input: 100, output: 50 });
		expect(state.completionVerdict).toBe("Line one · Line two");
		expect(state.suppressedEngineSystems.get("Line one\nLine two")).toBe(1);
	});

	test("caps suppressedEngineSystems at 64 entries on repeated system events", () => {
		const { handler, state } = makeBridgeHarness();
		for (let i = 0; i < 80; i += 1) {
			handler({ type: "retry", attempt: i, delayMs: 100, reason: `err-${i}` } as never);
		}
		expect(state.suppressedEngineSystems.size).toBeLessThanOrEqual(64);
	});
});
