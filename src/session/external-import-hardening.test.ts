import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importExternalSession, listExternalSessions } from "./external-import.ts";

let root: string;
let runtimeHome: string;
let externalHome: string;
let cwd: string;
let previousRuntimeHome: string | undefined;
let previousNakataRuntimeHome: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), "external-import-hardening-"));
  runtimeHome = join(root, "runtime-home");
  externalHome = join(root, "external-home");
  cwd = join(root, "cwd");
  mkdirSync(runtimeHome, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  previousRuntimeHome = process.env.SVELKA_RUNTIME_HOME;
  previousNakataRuntimeHome = process.env.NAKATA_RUNTIME_HOME;
  process.env.SVELKA_RUNTIME_HOME = runtimeHome;
  process.env.NAKATA_RUNTIME_HOME = runtimeHome;
});

afterEach(() => {
  if (previousRuntimeHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
  else process.env.SVELKA_RUNTIME_HOME = previousRuntimeHome;
  if (previousNakataRuntimeHome === undefined) delete process.env.NAKATA_RUNTIME_HOME;
  else process.env.NAKATA_RUNTIME_HOME = previousNakataRuntimeHome;
  rmSync(root, { recursive: true, force: true });
});

function writeCodex(id: string, content: string): void {
  const dir = join(externalHome, ".codex", "sessions");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.jsonl`), JSON.stringify({
    type: "response_item",
    payload: { type: "message", role: "user", content },
  }));
}

describe("external import hardening", () => {
  test("does not traverse symlinked foreign-session directories", () => {
    const sourceRoot = join(externalHome, ".claude", "projects");
    const outside = join(root, "outside-sessions");
    mkdirSync(sourceRoot, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "hidden.jsonl"), JSON.stringify({
      type: "user",
      message: { role: "user", content: "never use em dashes" },
    }));
    symlinkSync(outside, join(sourceRoot, "linked"), "dir");

    expect(listExternalSessions("claude", externalHome)).toEqual([]);
  });

  test("does not follow a symlinked foreign source-root ancestor", () => {
    const outsideCodex = join(root, "outside-codex");
    const outsideSessions = join(outsideCodex, "sessions");
    mkdirSync(outsideSessions, { recursive: true });
    writeFileSync(join(outsideSessions, "outside.jsonl"), JSON.stringify({
      type: "response_item",
      payload: { type: "message", role: "user", content: "outside private transcript" },
    }));
    mkdirSync(externalHome, { recursive: true });
    symlinkSync(outsideCodex, join(externalHome, ".codex"), "dir");

    expect(listExternalSessions("codex", externalHome)).toEqual([]);
  });

  test("does not follow a symlinked foreign source root", () => {
    const outsideSessions = join(root, "outside-direct-sessions");
    mkdirSync(outsideSessions, { recursive: true });
    writeFileSync(join(outsideSessions, "outside.jsonl"), JSON.stringify({
      type: "response_item",
      payload: { type: "message", role: "user", content: "outside root transcript" },
    }));
    mkdirSync(join(externalHome, ".codex"), { recursive: true });
    symlinkSync(outsideSessions, join(externalHome, ".codex", "sessions"), "dir");

    expect(listExternalSessions("codex", externalHome)).toEqual([]);
  });

  test("does not trust a symlinked selected external home boundary", () => {
    const realHome = join(root, "real-external-home");
    const linkedHome = join(root, "linked-external-home");
    const sessions = join(realHome, ".codex", "sessions");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, "outside.jsonl"), JSON.stringify({
      type: "response_item",
      payload: { type: "message", role: "user", content: "redirected home transcript" },
    }));
    symlinkSync(realHome, linkedHome, "dir");

    expect(listExternalSessions("codex", linkedHome)).toEqual([]);
  });

  test("skips an oversized transcript without hiding later bounded sessions", () => {
    const dir = join(externalHome, ".codex", "sessions");
    mkdirSync(dir, { recursive: true });
    const oversized = join(dir, "oversized.jsonl");
    writeFileSync(oversized, JSON.stringify({
      type: "response_item",
      payload: { type: "message", role: "user", content: "must not be parsed" },
    }));
    truncateSync(oversized, 32 * 1024 * 1024 + 1);
    writeCodex("bounded", "keep this session readable");

    const sessions = listExternalSessions("codex", externalHome);
    expect(sessions.some((session) => session.id === "oversized")).toBe(false);
    expect(sessions.find((session) => session.id === "bounded")?.messages[0]?.content).toBe("keep this session readable");
  });

  test("ambiguous selector prefixes fail instead of importing an arbitrary session", () => {
    writeCodex("rollout-shared-a", "first");
    writeCodex("rollout-shared-b", "second");

    expect(() => importExternalSession("codex", cwd, "rollout-shared", externalHome)).toThrow(/Ambiguous codex session selector/);
  });
});
