// Singleton guard: a second concurrent singleton command (default:
// `wrangler deploy`) is refused fail-closed, even via a bare invocation that
// bypasses repo-side lock scripts. Harmless lookalikes (--dry-run) pass.
import { afterEach, describe, expect, it } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import {
  bashTool,
  singletonConflict,
  singletonExempt,
  singletonPatterns,
} from "./bash.ts";
import type { ToolContext } from "./types.ts";

const PREV_PATTERNS = process.env.BASH_SINGLETON_PATTERNS;
const PREV_ALLOW = process.env.ALLOW_CONCURRENT_DEPLOY;

afterEach(() => {
  if (PREV_PATTERNS === undefined) delete process.env.BASH_SINGLETON_PATTERNS;
  else process.env.BASH_SINGLETON_PATTERNS = PREV_PATTERNS;
  if (PREV_ALLOW === undefined) delete process.env.ALLOW_CONCURRENT_DEPLOY;
  else process.env.ALLOW_CONCURRENT_DEPLOY = PREV_ALLOW;
});

function ctx(): ToolContext {
  return { cwd: "/tmp", env: {} } as ToolContext;
}

describe("singletonPatterns", () => {
  it("defaults to wrangler deploy", () => {
    delete process.env.BASH_SINGLETON_PATTERNS;
    expect(singletonPatterns()).toEqual(["wrangler deploy"]);
  });

  it("parses a custom comma list, dropping blanks", () => {
    process.env.BASH_SINGLETON_PATTERNS = " wrangler deploy ,, custom-job ";
    expect(singletonPatterns()).toEqual(["wrangler deploy", "custom-job"]);
  });
});

describe("singletonExempt", () => {
  it("exempts dry runs and help output", () => {
    expect(singletonExempt("npx wrangler deploy --dry-run")).toBe(true);
    expect(singletonExempt("npx wrangler deploy --help")).toBe(true);
    expect(singletonExempt("npx wrangler deploy")).toBe(false);
  });

  it("ALLOW_CONCURRENT_DEPLOY=1 exempts everything", () => {
    process.env.ALLOW_CONCURRENT_DEPLOY = "1";
    expect(singletonExempt("npx wrangler deploy")).toBe(true);
  });
});

describe("singletonConflict", () => {
  it("returns null when nothing matches", async () => {
    process.env.BASH_SINGLETON_PATTERNS = "no-such-singleton-anywhere";
    expect(await singletonConflict("echo hello")).toBeNull();
  });

  it("detects a live holder process and clears after it exits", async () => {
    const marker = `bash-singleton-probe-${process.pid}`;
    process.env.BASH_SINGLETON_PATTERNS = marker;
    const holder: ChildProcess = spawn("sh", ["-c", `echo ${marker} ready && sleep 30`], {
      stdio: "ignore",
      detached: true,
    });
    try {
      await new Promise((r) => setTimeout(r, 300));
      const conflict = await singletonConflict(`echo run ${marker}`);
      expect(conflict).not.toBeNull();
      expect(conflict!.pattern).toBe(marker);
      expect(conflict!.pids.length).toBeGreaterThan(0);
      // End-to-end: the tool refuses instead of running.
      const res = await bashTool.execute({ command: `echo run ${marker}` }, ctx());
      expect(res.isError).toBe(true);
      expect(res.content).toContain("already running");
    } finally {
      try {
        if (holder.pid) process.kill(-holder.pid, "SIGKILL");
      } catch {
        // already dead
      }
    }
    await new Promise((r) => setTimeout(r, 300));
    expect(await singletonConflict(`echo run ${marker}`)).toBeNull();
  });

  it("lets an unrelated command through", async () => {
    process.env.BASH_SINGLETON_PATTERNS = "no-such-singleton-anywhere";
    const res = await bashTool.execute({ command: "echo singleton-ok" }, ctx());
    expect(res.isError ?? false).toBe(false);
    expect(res.content).toContain("singleton-ok");
  });
});
