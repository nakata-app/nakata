import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandContext, CommandInput } from "../types.ts";
import { executeTasteCommand } from "./taste.ts";

function context(cwd: string): CommandContext {
  return {
    cwd,
    sessionId: "taste-failure-session",
    sessionPath: join(cwd, "session.jsonl"),
    model: "test-model",
    settings: {},
    toolNames: [],
    commands: [],
  };
}

function input(...args: string[]): CommandInput {
  return { args, raw: `/taste ${args.join(" ")}`.trim() };
}

test("status inspect and adaptive return command errors for an unsafe metadata path", async () => {
  const root = mkdtempSync(join(tmpdir(), "taste-command-failure-"));
  const home = join(root, "home");
  const outside = join(root, "outside");
  const cwd = join(root, "project");
  mkdirSync(join(home, ".svelka"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  symlinkSync(outside, join(home, ".svelka", "corrections"), "dir");

  try {
    const status = await executeTasteCommand(input("status"), context(cwd), { home });
    const inspect = await executeTasteCommand(input("inspect"), context(cwd), { home });
    const adaptive = await executeTasteCommand(input("adaptive", "off"), context(cwd), { home });

    expect(status.isError).toBe(true);
    expect(status.content).toContain("Taste status failed");
    expect(inspect.isError).toBe(true);
    expect(inspect.content).toContain("Inspect failed");
    expect(adaptive.isError).toBe(true);
    expect(adaptive.content).toContain("Adaptive setting failed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
