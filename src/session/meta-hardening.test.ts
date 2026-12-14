import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createSession, deleteSession } from "./jsonl-store.ts";
import { getNextSeq, loadSessionMeta, saveSessionMeta } from "./meta.ts";
import { resolveSessionPath } from "./store.ts";

const VALID_ID = "11111111-1111-4111-8111-111111111111";

test("implicit session metadata follows SVELKA_RUNTIME_HOME", () => {
  const runtimeHome = mkdtempSync(join(tmpdir(), "session-meta-runtime-home-"));
  const previous = process.env.SVELKA_RUNTIME_HOME;
  const previousNakata = process.env.NAKATA_RUNTIME_HOME;
  process.env.SVELKA_RUNTIME_HOME = runtimeHome;
  // nakataEnv() prefers NAKATA_*; an operator-exported NAKATA_RUNTIME_HOME
  // would shadow this isolation.
  process.env.NAKATA_RUNTIME_HOME = runtimeHome;
  try {
    const cwd = "/workspace/meta-runtime-home";
    saveSessionMeta(cwd, VALID_ID, { title: "runtime title", seq: 7 });

    expect(loadSessionMeta(cwd, VALID_ID)).toMatchObject({ title: "runtime title", seq: 7 });
    const metaPath = resolveSessionPath(cwd, VALID_ID, runtimeHome).replace(/\.jsonl$/, ".meta.json");
    expect(existsSync(metaPath)).toBe(true);
  } finally {
    if (previous === undefined) delete process.env.SVELKA_RUNTIME_HOME;
    else process.env.SVELKA_RUNTIME_HOME = previous;
    if (previousNakata === undefined) delete process.env.NAKATA_RUNTIME_HOME;
    else process.env.NAKATA_RUNTIME_HOME = previousNakata;
  }
});

test("oversized or malformed session metadata fails closed", () => {
  const home = mkdtempSync(join(tmpdir(), "session-meta-bounds-"));
  const cwd = "/workspace/meta-bounds";
  const metaPath = resolveSessionPath(cwd, VALID_ID, home).replace(/\.jsonl$/, ".meta.json");
  mkdirSync(dirname(metaPath), { recursive: true });

  writeFileSync(metaPath, `${JSON.stringify({ title: "looks-valid", seq: 42 })}${" ".repeat(5_000)}`);
  expect(loadSessionMeta(cwd, VALID_ID, home)).toEqual({});

  writeFileSync(metaPath, JSON.stringify({ title: "x".repeat(200), seq: -1, closedAt: -2, archivedAt: 4.5 }));
  expect(loadSessionMeta(cwd, VALID_ID, home)).toEqual({ title: "x".repeat(80) });
});

test("session metadata rejects invalid session ids before path use", () => {
  const home = mkdtempSync(join(tmpdir(), "session-meta-invalid-id-"));
  expect(loadSessionMeta("/workspace/project", "../escape", home)).toEqual({});
  expect(() => saveSessionMeta("/workspace/project", "../escape", { title: "bad" }, home)).toThrow(/invalid session id/);
});

test("seq highwater stays exact across createSession, direct seq edits, raw files, deletes, and symlink attacks", () => {
  const home = mkdtempSync(join(tmpdir(), "session-meta-highwater-"));
  const cwd = "/workspace/highwater-project";
  try {
    const s1 = createSession(cwd, home);
    const s2 = createSession(cwd, home);
    expect(loadSessionMeta(cwd, s1.id, home).seq).toBe(1);
    expect(loadSessionMeta(cwd, s2.id, home).seq).toBe(2);
    const dir = dirname(s1.path);
    expect(existsSync(join(dir, ".seq.highwater"))).toBe(true);

    // Direct saveSessionMeta with a higher seq invalidates highwater
    saveSessionMeta(cwd, s2.id, { seq: 50 }, home);
    expect(getNextSeq(cwd, home)).toBe(51);

    // Raw external .meta.json added out-of-band changes metaCount -> forces rescan
    const externalId = "22222222-2222-4222-8222-222222222222";
    writeFileSync(join(dir, `${externalId}.meta.json`), JSON.stringify({ seq: 80 }) + "\n");
    const s3 = createSession(cwd, home);
    expect(loadSessionMeta(cwd, s3.id, home).seq).toBe(81);

    // Deletion changes metaCount -> forces rescan cleanly
    deleteSession(s3.id, cwd, home);
    expect(getNextSeq(cwd, home)).toBe(81);

    // Symlinked .seq.highwater is ignored (fails closed to full scan)
    const decoy = join(home, "decoy.json");
    writeFileSync(decoy, JSON.stringify({ version: 1, maxSeq: 9999, metaCount: 3 }) + "\n");
    rmSync(join(dir, ".seq.highwater"), { force: true });
    symlinkSync(decoy, join(dir, ".seq.highwater"));
    expect(getNextSeq(cwd, home)).toBe(81);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
