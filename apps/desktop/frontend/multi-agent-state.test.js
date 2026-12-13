import { describe, test, expect } from "bun:test";
import { createMultiRun, currentRole, currentPrompt, recordMultiReply, stopMultiRun, saveChatUrl, multiReport } from "./multi-agent-state.js";

describe("bounded two-chat controller", () => {
  test("requires a task and begins with Architect", () => {
    expect(() => createMultiRun(" ")).toThrow();
    const run = createMultiRun("Verify pane geometry");
    expect(run.stage).toBe("await_a");
    expect(currentRole(run)).toBe("A");
    expect(currentPrompt(run)).toContain("read-only verification tests");
  });
  test("three exact handoffs then stops; cannot trigger a fourth", () => {
    let run = createMultiRun("Check a bug");
    run = recordMultiReply(run, "A plan");
    expect(run.stage).toBe("await_b");
    expect(currentPrompt(run)).toContain("A plan");
    run = recordMultiReply(run, "B found an ambiguity");
    expect(run.stage).toBe("await_final");
    expect(currentPrompt(run)).toContain("B found an ambiguity");
    run = recordMultiReply(run, "A revised final answer");
    expect(run.stage).toBe("complete");
    expect(run.replies.length).toBe(3);
    expect(currentPrompt(run)).toBe("");
    expect(() => recordMultiReply(run, "unwanted fourth reply")).toThrow();
    expect(multiReport(run)).toContain("human verification required");
  });
  test("stop disables handoff even if a reply arrives late", () => {
    const stop = stopMultiRun(createMultiRun("Something"));
    expect(currentPrompt(stop)).toBe("");
    expect(() => recordMultiReply(stop, "late answer")).toThrow();
  });
  test("rejects empty replies and preserves state", () => {
    const run = createMultiRun("Something");
    expect(() => recordMultiReply(run, " ")).toThrow();
    expect(run.replies).toHaveLength(0);
  });
  test("accepts only canonical ChatGPT links; no arbitrary navigation", () => {
    const run = createMultiRun("Something");
    expect(saveChatUrl(run, "a", "https://chatgpt.com/c/demo").urls.a).toBe("https://chatgpt.com/c/demo");
    expect(() => saveChatUrl(run, "a", "https://chatgpt.com/")).toThrow();
    expect(() => saveChatUrl(run, "a", "javascript:alert(1)")).toThrow();
    expect(() => saveChatUrl(run, "b", "https://chatgpt.com.evil.com/")).toThrow();
  });
});
