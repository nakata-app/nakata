import { describe, expect, it } from "bun:test";
import {
	assertLifecycleTransition,
	isTerminalLifecycleState,
	LifecycleTracker,
	type LifecycleEvent,
} from "./lifecycle.ts";

const event = (overrides: Partial<LifecycleEvent> = {}): LifecycleEvent => ({
	sequence: 0,
	at: 1,
	state: "provider_wait",
	terminal: false,
	attempt: { attemptId: "a1", attemptNumber: 0 },
	...overrides,
});

describe("canonical execution lifecycle protocol", () => {
	it("distinguishes terminal states", () => {
		expect(isTerminalLifecycleState("completed")).toBe(true);
		expect(isTerminalLifecycleState("failed")).toBe(true);
		expect(isTerminalLifecycleState("cancelled")).toBe(true);
		expect(isTerminalLifecycleState("tool_running")).toBe(false);
	});

	it("requires matching terminal metadata", () => {
		expect(() => assertLifecycleTransition(undefined, event({ state: "completed" }))).toThrow(
			"terminal mismatch",
		);
		expect(() => assertLifecycleTransition(undefined, event({ state: "completed", terminal: true }))).not.toThrow();
	});

	it("rejects stale ordering and late events", () => {
		const first = event({ sequence: 3 });
		const tracker = new LifecycleTracker(() => {});
		tracker.publish(first);
		expect(() => tracker.publish(event({ sequence: 3 }))).toThrow("advance monotonically");
		tracker.publish(event({ sequence: 4, state: "completed", terminal: true }));
		expect(() => tracker.publish(event({ sequence: 5, state: "streaming" }))).toThrow(
			"follow a terminal",
		);
	});

	it("allows recovery to use a new attempt only after sequence advances", () => {
		const seen: LifecycleEvent[] = [];
		const tracker = new LifecycleTracker((e) => seen.push(e));
		tracker.publish(event({ sequence: 0 }));
		tracker.publish(event({
			sequence: 1,
			state: "recovering",
			status: "retrying",
			attempt: { attemptId: "a1", attemptNumber: 0 },
		}));
		tracker.publish(event({
			sequence: 2,
			state: "provider_wait",
			attempt: { attemptId: "a2", attemptNumber: 1, previousAttemptId: "a1" },
		}));
		expect(seen.at(-1)?.attempt.attemptId).toBe("a2");
	});

	it("rejects a lower attempt number", () => {
		const previous = event({ sequence: 2, attempt: { attemptId: "a2", attemptNumber: 1 } });
		expect(() => assertLifecycleTransition(previous, event({
			sequence: 3,
			attempt: { attemptId: "a1", attemptNumber: 0 },
		}))).toThrow("backwards");
	});
});
