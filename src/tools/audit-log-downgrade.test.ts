import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAuditLog, verifyAuditLog, type AuditEntry } from "./audit-log.ts";

describe("audit log signed-chain downgrade protection", () => {
  test("removing chain fields from the signed tail is tampering", () => {
    const cwd = mkdtempSync(join(tmpdir(), "svelka-audit-downgrade-"));
    try {
      const log = createAuditLog(cwd, "signed-tail");
      log.record({ tool: "Read", input: "{}", result: "ok", error: false, ms: 1 });
      log.record({ tool: "Write", input: "{}", result: "ok", error: false, ms: 2 });

      const lines = readFileSync(log.path, "utf8").trim().split("\n");
      const tail = JSON.parse(lines[1]!) as AuditEntry;
      delete tail.hash;
      delete tail.prevHash;
      lines[1] = JSON.stringify(tail);
      writeFileSync(log.path, `${lines.join("\n")}\n`, "utf8");

      const verdict = verifyAuditLog(cwd, "signed-tail");
      expect(verdict.ok).toBe(false);
      expect(verdict.brokenAt).toBe(2);
      expect(verdict.chained).toBe(1);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("keeps a legacy unsigned prefix compatible with a newly signed continuation", () => {
    const cwd = mkdtempSync(join(tmpdir(), "svelka-audit-legacy-prefix-"));
    try {
      const dir = join(cwd, ".svelka", "audit");
      const path = join(dir, "legacy-prefix.jsonl");
      mkdirSync(dir, { recursive: true });
      writeFileSync(path, `${JSON.stringify({ ts: "legacy", tool: "Read", input: "", result: "", error: false, ms: 0 })}\n`, "utf8");

      const log = createAuditLog(cwd, "legacy-prefix");
      log.record({ tool: "Write", input: "{}", result: "ok", error: false, ms: 1 });

      const verdict = verifyAuditLog(cwd, "legacy-prefix");
      expect(verdict.ok).toBe(true);
      expect(verdict.total).toBe(2);
      expect(verdict.chained).toBe(1);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
