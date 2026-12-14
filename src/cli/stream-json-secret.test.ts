import { expect, test } from "bun:test";
import { SECRET_MARK } from "../agent/secret-guard.ts";
import { streamJsonEventLine } from "./stream-json.ts";

const secret = `sk-${"y".repeat(28)}`;

test("stream-json redacts credential-shaped tool results", () => {
	const line = streamJsonEventLine({
		type: "tool_result",
		toolResult: { toolCallId: "call-1", content: `credential ${secret}`, isError: false },
	});
	expect(line?.type).toBe("tool_result");
	if (line?.type === "tool_result") {
		expect(line.content).toContain(SECRET_MARK);
		expect(line.content).not.toContain(secret);
	}
});
