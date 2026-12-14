import { describe, expect, test } from "bun:test";
import { basename, dirname, join } from "node:path";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createAuditLog, readAuditLog, verifyAuditLog } from "./audit-log.ts";

describe("audit log path boundaries", () => {
  test("hashes traversal-like session ids into the audit directory", () => {
    const root = mkdtempSync(join(tmpdir(), "svelka-audit-boundary-"));
    try {
      const log = createAuditLog(root, "../../escape/session");
      log.record({ tool: "Read", input: "{}", result: "ok", error: false, ms: 1 });

      const auditDir = join(root, ".svelka", "audit");
      expect(dirname(log.path)).toBe(auditDir);
      expect(basename(log.path)).toMatch(/^session-[a-f0-9]{64}\.jsonl$/);
      expect(readAuditLog(root, "../../escape/session")).toHaveLength(1);
      expect(verifyAuditLog(root, "../../escape/session").ok).toBe(true);
      expect(existsSync(join(root, "escape", "session.jsonl"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("accepts the .svelka -> sibling .nakata compatibility alias", () => {
    const root = mkdtempSync(join(tmpdir(), "svelka-audit-nakata-alias-"));
    try {
      mkdirSync(join(root, ".nakata"), { recursive: true });
      symlinkSync(".nakata", join(root, ".svelka"), "dir");
      const log = createAuditLog(root, "session-alias");
      log.record({ tool: "Read", input: "{}", result: "ok", error: false, ms: 1 });
      expect(log.path).toBe(join(root, ".nakata", "audit", "session-alias.jsonl"));
      expect(readAuditLog(root, "session-alias")).toHaveLength(1);
      expect(verifyAuditLog(root, "session-alias").ok).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("still refuses a .svelka symlink to any non-sibling target", () => {
    const root = mkdtempSync(join(tmpdir(), "svelka-audit-bad-root-alias-"));
    const outside = mkdtempSync(join(tmpdir(), "svelka-audit-outside-root-"));
    try {
      symlinkSync(outside, join(root, ".svelka"), "dir");
      expect(() => createAuditLog(root, "session-bad-alias")).toThrow(/audit log refuses symlink/);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("refuses a symlinked audit directory without touching its target", () => {
    const root = mkdtempSync(join(tmpdir(), "svelka-audit-symlink-dir-"));
    const cwd = join(root, "repo");
    const outside = join(root, "outside");
    try {
      mkdirSync(join(cwd, ".svelka"), { recursive: true });
      mkdirSync(outside, { recursive: true });
      symlinkSync(outside, join(cwd, ".svelka", "audit"), "dir");

      expect(() => createAuditLog(cwd, "session-1")).toThrow(/audit log refuses symlink/);
      expect(readdirSync(outside)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("does not follow a log-file symlink introduced after logger creation", () => {
    const root = mkdtempSync(join(tmpdir(), "svelka-audit-symlink-file-"));
    const outside = join(root, "outside.jsonl");
    try {
      const log = createAuditLog(root, "session-2");
      writeFileSync(outside, "sentinel\n", "utf8");
      symlinkSync(outside, log.path);

      log.record({ tool: "Write", input: "{}", result: "ok", error: false, ms: 1 });
      expect(readFileSync(outside, "utf8")).toBe("sentinel\n");
      expect(readAuditLog(root, "session-2")).toEqual([]);
      expect(verifyAuditLog(root, "session-2").ok).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
