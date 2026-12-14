import { expect, test } from "bun:test";
import { classifyHeadlessStop, terminalStateForStop } from "./auto-resume.ts";

test("headless terminal states distinguish completion from limits and failures", () => {
	expect(terminalStateForStop({ kind: "done" })).toBe("success");
	expect(terminalStateForStop({ kind: "max_turns", turns: 20 })).toBe("budget_exhausted");
	expect(terminalStateForStop({ kind: "max_time", elapsedMs: 1000 })).toBe("timeout");
	expect(terminalStateForStop({ kind: "user_interrupt" })).toBe("cancelled");
	expect(terminalStateForStop({ kind: "provider_error", message: "rate", attempt: 1 })).toBe("error");
	expect(terminalStateForStop({ kind: "unknown_error", message: "boom" })).toBe("error");
	expect(terminalStateForStop(classifyHeadlessStop({ exitCode: 1, error: "max turns (20) exceeded" }))).toBe("budget_exhausted");
	expect(terminalStateForStop(classifyHeadlessStop({ exitCode: 1, error: "time limit (1000ms) exceeded", maxMs: 1000 }))).toBe("timeout");
	expect(terminalStateForStop(classifyHeadlessStop({ exitCode: 0, stopReason: "end_turn" }))).toBe("success");
});
