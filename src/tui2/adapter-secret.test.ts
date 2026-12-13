import { expect, test } from "bun:test";
import { SECRET_MARK } from "../agent/secret-guard.ts";
import { engineEventToTurnEvent } from "./adapter.ts";

const secret = `sk-${"x".repeat(28)}`;

test("TUI tool results redact credential-shaped output", () => {
	const event = engineEventToTurnEvent({
		type: "tool_result",
		toolResult: { toolCallId: "call-1", content: `token=${secret}` },
	});
	expect(event?.type).toBe("tool_finish");
	if (event?.type === "tool_finish") {
		expect(event.content).toContain(SECRET_MARK);
		expect(event.content).not.toContain(secret);
	}
});

test("TUI live tool output redacts credential-shaped chunks", () => {
	const event = engineEventToTurnEvent({
		type: "tool_output",
		toolOutput: { toolCallId: "call-1", chunk: `stdout ${secret}\n` },
	});
	expect(event?.type).toBe("tool_output");
	if (event?.type === "tool_output") {
		expect(event.chunk).toContain(SECRET_MARK);
		expect(event.chunk).not.toContain(secret);
	}
});
