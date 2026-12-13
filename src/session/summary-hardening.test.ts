import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPreviousSummary, savePreviousSummary } from "./summary.ts";

describe("previous summary persistence hardening", () => {
  it("refuses a symlinked summary on read and write", () => {
    const dir = mkdtempSync(join(tmpdir(), "svelka-summary-"));
    try {
      const session = join(dir, "00000000-0000-4000-8000-000000000000.jsonl");
      const summary = session.replace(/\.jsonl$/, ".summary.json");
      const victim = join(dir, "victim.json");
      writeFileSync(victim, JSON.stringify({ summary: "secret" }));
      symlinkSync(victim, summary);
      expect(loadPreviousSummary(session)).toBe("");
      savePreviousSummary(session, "replacement");
      expect(JSON.parse(readFileSync(victim, "utf8")).summary).toBe("secret");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects oversized persisted and generated summaries", () => {
    const dir = mkdtempSync(join(tmpdir(), "svelka-summary-"));
    try {
      const session = join(dir, "00000000-0000-4000-8000-000000000000.jsonl");
      const summary = session.replace(/\.jsonl$/, ".summary.json");
      mkdirSync(dir, { recursive: true });
      writeFileSync(summary, JSON.stringify({ summary: "x".repeat(600 * 1024) }));
      expect(loadPreviousSummary(session)).toBe("");
      rmSync(summary, { force: true });
      savePreviousSummary(session, "x".repeat(600 * 1024));
      expect(loadPreviousSummary(session)).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
