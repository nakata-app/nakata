import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { externalTranscriptPathSafe } from "./external-path-safety.ts";

test("external transcript path safety rejects redirected descendant parents", () => {
  const base = mkdtempSync(join(tmpdir(), "external-path-safe-"));
  const home = join(base, "home");
  const root = join(home, ".codex", "sessions");
  const nested = join(root, "2026", "09");
  mkdirSync(nested, { recursive: true });
  const safe = join(nested, "session.jsonl");
  writeFileSync(safe, "{}\n");
  expect(externalTranscriptPathSafe(home, root, safe)).toBe(true);

  const outside = join(base, "outside");
  mkdirSync(outside, { recursive: true });
  const outsideFile = join(outside, "session.jsonl");
  writeFileSync(outsideFile, "{}\n");
  const link = join(root, "redirected");
  symlinkSync(outside, link, "dir");
  expect(externalTranscriptPathSafe(home, root, join(link, "session.jsonl"))).toBe(false);
  expect(externalTranscriptPathSafe(home, root, outsideFile)).toBe(false);
});

test("external transcript path safety rejects a symlinked source-root ancestor", () => {
  const base = mkdtempSync(join(tmpdir(), "external-path-root-link-"));
  const home = join(base, "home");
  const outsideCodex = join(base, "outside-codex");
  mkdirSync(join(home), { recursive: true });
  mkdirSync(join(outsideCodex, "sessions"), { recursive: true });
  symlinkSync(outsideCodex, join(home, ".codex"), "dir");
  const root = join(home, ".codex", "sessions");
  const target = join(root, "session.jsonl");
  writeFileSync(join(outsideCodex, "sessions", "session.jsonl"), "{}\n");
  expect(externalTranscriptPathSafe(home, root, target)).toBe(false);
});
