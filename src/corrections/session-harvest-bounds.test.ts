import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HARVEST_MESSAGE_LIMIT, harvestSessions, lastScannedSessionCount, shouldShowTasteAxis, tasteHistoryDecision, type HarvestDeps } from "./session-harvest.ts";

test("session harvest always uses a bounded transcript tail", () => {
  let seenMaxTail: number | undefined;
  const deps: HarvestDeps = {
    listSessions: ((_cwd: string, _home?: string, _options?: unknown) => [{ id: "s1", seq: 0 }]) as HarvestDeps["listSessions"],
    readSession: ((_id: string, _cwd: string, _home?: string, maxTail?: number) => {
      seenMaxTail = maxTail;
      return [];
    }) as HarvestDeps["readSession"],
    observeCorrectionPrompt: (() => undefined) as HarvestDeps["observeCorrectionPrompt"],
  };

  const summary = harvestSessions({ cwd: "/project" }, deps);
  expect(summary.sessions).toBe(1);
  expect(seenMaxTail).toBe(HARVEST_MESSAGE_LIMIT);
  expect(HARVEST_MESSAGE_LIMIT).toBeGreaterThan(0);
});

test("manual harvest skips oversized user records before observer work", () => {
  let observerCalls = 0;
  const deps: HarvestDeps = {
    listSessions: (() => [{ id: "history-1", path: "unused", mtimeMs: 0, firstUserLine: "history" }]) as HarvestDeps["listSessions"],
    readSession: (() => [
      { type: "user", content: "x".repeat(5_000), timestamp: "2026-01-01T00:00:00Z" },
      { type: "user", content: "prefer concise responses", timestamp: "2026-01-01T00:00:01Z" },
    ]) as HarvestDeps["readSession"],
    observeCorrectionPrompt: (({ text }: { text: string }) => {
      observerCalls += 1;
      return { kind: "saved", label: text, scope: "personal", message: "" };
    }) as HarvestDeps["observeCorrectionPrompt"],
  };

  const result = harvestSessions({ cwd: "/project" }, deps);
  expect(observerCalls).toBe(1);
  expect(result.messages).toBe(1);
  expect(result.evidence).toBe(1);
});

test("oversized startup harvest marker is ignored instead of read as state", () => {
  const home = mkdtempSync(join(tmpdir(), "taste-harvest-marker-bound-"));
  const projectKey = "/project/marker-bound";
  const markerKey = createHash("sha256").update(projectKey).digest("hex").slice(0, 24);
  const dir = join(home, ".svelka", "corrections");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `.taste-scanned-${markerKey}`), `42${" ".repeat(5_000)}`);

  expect(lastScannedSessionCount(projectKey, home)).toBe(0);
});

test("startup harvest count accepts only canonical non-negative safe integers", () => {
  const home = mkdtempSync(join(tmpdir(), "taste-harvest-marker-canonical-"));
  const projectKey = "/project/marker-canonical";
  const markerKey = createHash("sha256").update(projectKey).digest("hex").slice(0, 24);
  const dir = join(home, ".svelka", "corrections");
  const marker = join(dir, `.taste-scanned-${markerKey}`);
  mkdirSync(dir, { recursive: true });

  for (const invalid of ["42garbage", "-1", "4.2", "01", String(Number.MAX_SAFE_INTEGER + 1)]) {
    writeFileSync(marker, invalid);
    expect(lastScannedSessionCount(projectKey, home)).toBe(0);
  }

  writeFileSync(marker, "42");
  expect(lastScannedSessionCount(projectKey, home)).toBe(42);
});

test("startup taste decision accepts only exact durable values", () => {
  const home = mkdtempSync(join(tmpdir(), "taste-harvest-decision-canonical-"));
  const projectKey = "/project/decision-canonical";
  const markerKey = createHash("sha256").update(projectKey).digest("hex").slice(0, 24);
  const dir = join(home, ".svelka", "corrections");
  const decision = join(dir, `.taste-decision-${markerKey}`);
  mkdirSync(dir, { recursive: true });

  for (const invalid of ["yes", "no", "accepted later", "DECLINED", ""]) {
    writeFileSync(decision, invalid);
    expect(tasteHistoryDecision(projectKey, home)).toBeUndefined();
    expect(shouldShowTasteAxis({ projectKey, sessionCount: 5, home })).toBe(true);
  }

  writeFileSync(decision, "accepted");
  expect(tasteHistoryDecision(projectKey, home)).toBe("accepted");
  expect(shouldShowTasteAxis({ projectKey, sessionCount: 50, home })).toBe(false);

  writeFileSync(decision, "declined");
  expect(tasteHistoryDecision(projectKey, home)).toBe("declined");
  expect(shouldShowTasteAxis({ projectKey, sessionCount: 50, home })).toBe(false);
});
