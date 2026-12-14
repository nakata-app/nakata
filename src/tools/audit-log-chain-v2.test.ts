import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AUDIT_GENESIS_HASH, createAuditLog, verifyAuditLog, type AuditEntry } from "./audit-log.ts";

function legacyV1Hash(entry: AuditEntry): string {
  return createHash("sha256")
    .update([
      AUDIT_GENESIS_HASH,
      entry.ts,
      entry.tool,
      entry.input,
      entry.result,
      String(entry.error),
      String(entry.ms),
    ].join("|"))
    .digest("hex");
}

describe("audit log canonical v2 chain payload", () => {
  test("moving delimiter bytes between signed fields breaks verification", () => {
    const cwd = mkdtempSync(join(tmpdir(), "svelka-audit-v2-boundary-"));
    try {
      const log = createAuditLog(cwd, "v2-boundary");
      log.record({ tool: "A|B", input: "C", result: "ok", error: false, ms: 1 });

      const entry = JSON.parse(readFileSync(log.path, "utf8").trim()) as AuditEntry;
      expect(entry.chainVersion).toBe(2);
      entry.tool = "A";
      entry.input = "B|C";
      writeFileSync(log.path, `${JSON.stringify(entry)}\n`, "utf8");

      const verdict = verifyAuditLog(cwd, "v2-boundary");
      expect(verdict.ok).toBe(false);
      expect(verdict.brokenAt).toBe(1);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("continues a valid legacy v1 signed chain with a v2 entry", () => {
    const cwd = mkdtempSync(join(tmpdir(), "svelka-audit-v1-v2-"));
    try {
      const dir = join(cwd, ".svelka", "audit");
      const path = join(dir, "mixed-chain.jsonl");
      mkdirSync(dir, { recursive: true });
      const legacy: AuditEntry = {
        ts: "2026-09-16T00:00:00.000Z",
        tool: "Read",
        input: "{}",
        result: "ok",
        error: false,
        ms: 1,
        prevHash: AUDIT_GENESIS_HASH,
      };
      legacy.hash = legacyV1Hash(legacy);
      writeFileSync(path, `${JSON.stringify(legacy)}\n`, "utf8");

      const log = createAuditLog(cwd, "mixed-chain");
      log.record({ tool: "Write", input: "{}", result: "ok", error: false, ms: 2 });

      const entries = readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line) as AuditEntry);
      expect(entries[0]?.chainVersion).toBeUndefined();
      expect(entries[1]?.chainVersion).toBe(2);
      expect(entries[1]?.prevHash).toBe(entries[0]?.hash);
      expect(verifyAuditLog(cwd, "mixed-chain")).toMatchObject({ ok: true, total: 2, chained: 2 });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
