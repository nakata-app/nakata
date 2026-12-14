import { describe, expect, test } from "bun:test";
import type { ZeusProgressEvent } from "../director/zeus.ts";
import { allTerminal, cardLabel, createFleetStore, } from "./fleet-store.ts";

const ev = (over: Partial<ZeusProgressEvent>): ZeusProgressEvent => ({
	source: "zeus",
	index: 0,
	total: 1,
	workerType: "worker",
	task: "task",
	phase: "start",
	...over,
});

describe("fleet store", () => {
	test("start event creates a card with one worker", () => {
		const store = createFleetStore();
		store.applyEvent(ev({ phase: "start", index: 0 }));
		expect(store.flush()).toBe(true);
		expect(store.groups).toHaveLength(1);
		expect(store.groups[0]!.label).toBe("⚡ zeus");
		expect(store.groups[0]!.workers).toHaveLength(1);
	});

	test("running updates the same worker, not a new one", () => {
		const store = createFleetStore();
		store.applyEvent(ev({ phase: "start", index: 0 }));
		store.applyEvent(ev({ phase: "running", index: 0, activity: "thinking" }));
		store.flush();
		expect(store.groups[0]!.workers).toHaveLength(1);
		expect(store.groups[0]!.workers[0]!.activity).toBe("thinking");
	});

	test("terminal batch drops the card on flush", () => {
		const store = createFleetStore();
		store.applyEvent(ev({ phase: "start", index: 0 }));
		store.applyEvent(ev({ phase: "done", index: 0 }));
		expect(store.flush()).toBe(true);
		expect(store.groups).toHaveLength(0);
	});

	test("a finished batch is sealed for the transcript before the card drops", () => {
		const store = createFleetStore();
		store.applyEvent(ev({ phase: "start", index: 0, task: "audit the auth flow" }));
		store.applyEvent(
			ev({
				phase: "done",
				index: 0,
				task: "audit the auth flow",
				summary: "auth flow looks solid",
				confidence: 90,
				startedAt: Date.now() - 1500,
				tokens: { input: 1200, output: 300 },
			}),
		);
		store.flush();
		// Match entry.ts's real consumer order: discover pending sources first,
		// then read each payload into the permanent transcript.
		expect(store.consumeSealedSources()).toEqual(["zeus"]);
		const text = store.sealedText("zeus");
		expect(text).toContain("● ⚡ zeus");
		expect(text).toContain("✓");
		expect(text).toContain("audit the auth flow");
		expect(text).toContain("auth flow looks solid (90%)");
		expect(text).toContain("↓ 1.5k tokens");
		expect(store.consumeSealedSources()).toEqual([]);
	});

	test("batched done then new start seals the prior source before rollover", () => {
		const store = createFleetStore();
		store.applyEvent(ev({ phase: "start", task: "first batch" }));
		store.applyEvent(ev({ phase: "done", task: "first batch", summary: "first finished" }));
		// Simulate the progress batcher coalescing a new dispatch in the same tick,
		// before its terminal microtask has called store.flush().
		store.applyEvent(ev({ phase: "start", task: "second batch" }));
		expect(store.consumeSealedSources()).toEqual(["zeus"]);
		const first = store.sealedText("zeus");
		expect(first).toContain("first batch");
		expect(first).toContain("first finished");
		store.flush();
		expect(store.groups).toHaveLength(1);
		expect(store.groups[0]!.workers[0]!.task).toBe("second batch");
	});

	test("an errored worker seals with the ✗ icon", () => {
		const store = createFleetStore();
		store.applyEvent(ev({ phase: "start", index: 0 }));
		store.applyEvent(ev({ phase: "error", index: 0, summary: "provider 429" }));
		store.flush();
		expect(store.sealedText("zeus")).toContain("✗");
	});

	test("seal is consumed once; a second batch of the same source seals again", () => {
		const store = createFleetStore();
		store.applyEvent(ev({ phase: "start", index: 0 }));
		store.applyEvent(ev({ phase: "done", index: 0 }));
		store.flush();
		expect(store.consumeSealedSources()).toEqual(["zeus"]);
		expect(store.sealedText("zeus")).not.toBeNull();
		// Payload read: nothing remains to re-emit.
		expect(store.consumeSealedSources()).toEqual([]);
		expect(store.sealedText("zeus")).toBeNull();
		// New batch on the same source seals afresh when it finishes.
		store.applyEvent(ev({ phase: "start", index: 0 }));
		store.applyEvent(ev({ phase: "done", index: 0 }));
		store.flush();
		expect(store.consumeSealedSources()).toEqual(["zeus"]);
		expect(store.sealedText("zeus")).not.toBeNull();
		expect(store.consumeSealedSources()).toEqual([]);
	});

	test("hasLiveWorkers is false after all workers finish", () => {
		const store = createFleetStore();
		store.applyEvent(ev({ phase: "start", index: 0 }));
		store.applyEvent(ev({ phase: "running", index: 0 }));
		store.flush();
		expect(store.hasLiveWorkers()).toBe(true);
		store.applyEvent(ev({ phase: "done", index: 0 }));
		store.flush();
		expect(store.hasLiveWorkers()).toBe(false);
	});

	test("activity log keeps the last 4 distinct entries", () => {
		const store = createFleetStore();
		store.applyEvent(ev({ phase: "start", index: 0 }));
		for (let i = 1; i <= 6; i++) {
			store.applyEvent(ev({ phase: "running", index: 0, activity: `step ${i}` }));
		}
		store.flush();
		const log = store.groups[0]!.workers[0]!.activityLog ?? [];
		expect(log).toEqual(["step 3", "step 4", "step 5", "step 6"]);
	});

	test("output tail is capped at 4000 chars", () => {
		const store = createFleetStore();
		store.applyEvent(ev({ phase: "start", index: 0 }));
		store.applyEvent(ev({ phase: "running", index: 0, textDelta: "x".repeat(5000) }));
		store.flush();
		const tail = store.groups[0]!.workers[0]!.outputTail ?? "";
		expect(tail.length).toBe(4000);
	});

	test("card label maps known sources", () => {
		expect(cardLabel("zeus")).toBe("⚡ zeus");
		expect(cardLabel("mcp-zeus")).toBe("⚡ zeus · MCP");
		expect(cardLabel("nest")).toBe("🐣 nest");
		expect(cardLabel("fleet")).toBe("🚀 fleet");
		expect(cardLabel("agent")).toBe("👾 agent");
		expect(cardLabel("custom")).toBe("custom");
	});

	test("allTerminal requires at least one worker", () => {
		expect(allTerminal({ id: "x", label: "x", workers: [] })).toBe(false);
		expect(
			allTerminal({
				id: "x",
				label: "x",
				workers: [{ index: 0, workerType: "w", task: "t", phase: "done" }],
			}),
		).toBe(true);
	});

	test("workflow progress attaches sessionId onto FleetGroupView", () => {
		const store = createFleetStore();
		store.applyEvent(ev({ source: "workflow", sessionId: "wf-sess-1", phase: "start", index: 0 }));
		store.flush();
		expect(store.groups).toHaveLength(1);
		expect(store.groups[0]!.sessionId).toBe("wf-sess-1");
	});
});
