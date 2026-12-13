import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importExternalSession } from "./external-import.ts";
import { setSessionArchived } from "./store.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("archiving an imported session does not allow the same external transcript to be imported again", () => {
  const root = mkdtempSync(join(tmpdir(), "external-import-archived-"));
  roots.push(root);
  const runtimeHome = join(root, "runtime-home");
  const externalHome = join(root, "external-home");
  const cwd = join(root, "project");
  mkdirSync(runtimeHome, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const codexDir = join(externalHome, ".codex", "sessions");
  mkdirSync(codexDir, { recursive: true });
  writeFileSync(join(codexDir, "rollout-archived.jsonl"), JSON.stringify({
    type: "response_item",
    payload: { type: "message", role: "user", content: "Keep future changes small and reviewable." },
  }));

  const previous = process.env.SVELKA_RUNTIME_HOME;
  const previousNakata = process.env.NAKATA_RUNTIME_HOME;
  process.env.SVELKA_RUNTIME_HOME = runtimeHome;
  process.env.NAKATA_RUNTIME_HOME = runtimeHome;
  try {
    const first = importExternalSession("codex", cwd, undefined, externalHome);
    expect(setSessionArchived(first.handle.id, cwd, true, runtimeHome)).toBe(true);
    expect(() => importExternalSession("codex", cwd, undefined, externalHome)).toThrow(/already imported/);
  } finally {
    if (previous === undefined) delete process.env.SVELKA_RUNTIME_HOME;
    else process.env.SVELKA_RUNTIME_HOME = previous;
    if (previousNakata === undefined) delete process.env.NAKATA_RUNTIME_HOME;
    else process.env.NAKATA_RUNTIME_HOME = previousNakata;
  }
});
