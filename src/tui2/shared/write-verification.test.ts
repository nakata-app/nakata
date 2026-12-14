import { expect, test } from "bun:test";
import { SuccessfulWriteTracker } from "./write-verification.ts";

const writeCall = (id: string) => ({
	type: "tool_call" as const,
	toolCall: { id, name: "Write", input: { path: "x" } },
});

const result = (id: string, isError?: boolean) => ({
	type: "tool_result" as const,
	toolResult: { toolCallId: id, content: isError ? "denied" : "ok", isError },
});

test("a denied or failed write does not count as a completed mutation", () => {
	const tracker = new SuccessfulWriteTracker();
	tracker.observe(writeCall("denied"));
	tracker.observe(result("denied", true));
	expect(tracker.didWrite).toBe(false);
});

test("a sealed successful write result enables post-turn verification", () => {
	const tracker = new SuccessfulWriteTracker();
	tracker.observe(writeCall("ok"));
	expect(tracker.didWrite).toBe(false);
	tracker.observe(result("ok", false));
	expect(tracker.didWrite).toBe(true);
});

test("an unrelated successful tool result cannot satisfy a pending write", () => {
	const tracker = new SuccessfulWriteTracker();
	tracker.observe(writeCall("write"));
	tracker.observe(result("read", false));
	expect(tracker.didWrite).toBe(false);
});
