import { describe, expect, test } from "bun:test";
import { setTodos } from "../tools/todo-write.ts";
import { composeStopOutcome, pendingWorkReason } from "./pending-work-stop.ts";

describe("pendingWorkReason", () => {
	test("reads the live plan by default, not a snapshot", () => {
		setTodos([{ id: "1", content: "ship the fix", status: "in_progress" }] as never);
		expect(pendingWorkReason()).toContain("ship the fix");
		setTodos([]);
		expect(pendingWorkReason()).toBeNull();
	});

	test("a clear queue does not block anything", () => {
		expect(pendingWorkReason([])).toBeNull();
		expect(pendingWorkReason([{ content: "done", status: "completed" }])).toBeNull();
	});

	test("counts every open item and names the first one", () => {
		const reason = pendingWorkReason([
			{ content: "first done", status: "completed" },
			{ content: "write the gate test", status: "in_progress" },
			{ content: "run the suite", status: "pending" },
		]);
		expect(reason).toContain("2 open plan item");
		expect(reason).toContain("write the gate test");
		expect(reason).toContain("do not ask for confirmation");
	});

	test("an untitled item still produces a usable instruction", () => {
		expect(pendingWorkReason([{ content: "   ", status: "pending" }])).toContain("(untitled item)");
	});
});

describe("composeStopOutcome", () => {
	test("no queue and no hook means a plain stop", () => {
		expect(composeStopOutcome(null)).toEqual({ blocked: false, stop: false });
	});

	test("the queue blocks a stop even when no user hook is configured", () => {
		expect(composeStopOutcome("Queued work remains")).toMatchObject({ blocked: true, stop: false, reason: "Queued work remains" });
	});

	test("an explicit user stop wins over the queue", () => {
		const user = { blocked: true, stop: true, reason: "user said stop" };
		expect(composeStopOutcome("Queued work remains", user)).toBe(user);
	});

	test("a user block keeps its corrective context but yields the reason to the queue", () => {
		const merged = composeStopOutcome("Queued work remains", { blocked: true, stop: false, reason: "hook reason", additionalContext: "check the log" });
		expect(merged).toMatchObject({ blocked: true, reason: "Queued work remains", additionalContext: "check the log" });
	});

	test("without a queue the user outcome passes through untouched", () => {
		const user = { blocked: false, stop: false };
		expect(composeStopOutcome(null, user)).toBe(user);
	});
});
