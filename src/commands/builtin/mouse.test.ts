import { expect, test } from "bun:test";
import { mouseCommand } from "./mouse.ts";
import type { CommandContext } from "../types.ts";

const context = { cwd: "/tmp", sessionId: "test", sessionPath: "/tmp/session", model: "test", settings: {}, toolNames: [], commands: [] } as CommandContext;
const invoke = (arg?: string) => mouseCommand.execute({ args: arg ? [arg] : [], raw: arg ? `/mouse ${arg}` : "/mouse" }, context);

test("mouse command documents both native selection and explicit drag copy", async () => {
  const result = await invoke();
  expect(result.content).toContain("/mouse select | full | copy | native | off");
  expect(result.content).toContain("Cmd+C");
});

test("native is a truthful alias for terminal-managed off mode", async () => {
  const result = await invoke("native");
  expect(result.isError).not.toBe(true);
  expect(result.content).toContain("off (native terminal selection)");
});

test("copy is accepted and unknown modes are rejected", async () => {
  expect((await invoke("copy")).isError).not.toBe(true);
  expect((await invoke("wrong")).isError).toBe(true);
});
