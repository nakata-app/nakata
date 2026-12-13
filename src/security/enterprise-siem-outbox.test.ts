import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acknowledgeEnterpriseSiemEvent,
  claimEnterpriseSiemEvent,
  enqueueEnterpriseSiemEvent,
  failEnterpriseSiemEvent,
  getEnterpriseSiemQueueEntry,
  getEnterpriseSiemQueueStatus,
  listDueEnterpriseSiemEventIds,
} from "./enterprise-siem-outbox.ts";
import type { EnterpriseIntegrationConfig } from "./enterprise-integrations.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(pathName = "siem-outbox.json") {
  const dir = mkdtempSync(join(tmpdir(), "nakata-siem-outbox-test-"));
  dirs.push(dir);
  const path = join(dir, pathName);
  const config: EnterpriseIntegrationConfig = {
    version: 1,
    siem: { kind: "splunk-hec", endpoint: "https://splunk.example.test/services/collector/event", tokenEnv: "SIEM_TEST_TOKEN", queueFile: path },
  };
  return { dir, path, config };
}

describe("Enterprise durable SIEM outbox", () => {
  test("persists audit events before network delivery and survives a fresh module read", () => {
    const fx = fixture();
    const eventId = enqueueEnterpriseSiemEvent(fx.config, {
      action: "nakata.enterprise.tool_attempt",
      outcome: "info",
      actor: "employee@example.test",
      resource: "WebFetch",
      timestamp: new Date().toISOString(),
    });
    expect(eventId.length).toBeGreaterThan(20);
    expect(getEnterpriseSiemQueueStatus(fx.config)).toMatchObject({ pending: 1, leased: 0 });
    const stored = getEnterpriseSiemQueueEntry(fx.config, eventId);
    expect(stored).toMatchObject({
      eventId,
      attempts: 0,
      event: { action: "nakata.enterprise.tool_attempt", actor: "employee@example.test" },
    });
    expect(listDueEnterpriseSiemEventIds(fx.config)).toEqual([eventId]);
  });

  test("allows only one active delivery lease, then acknowledges exactly that lease", () => {
    const fx = fixture();
    const id = enqueueEnterpriseSiemEvent(fx.config, { action: "tool.attempt", outcome: "info" });
    const first = claimEnterpriseSiemEvent(fx.config, id);
    expect(first).not.toBeNull();
    expect(first!.leaseId).toBeTruthy();
    expect(claimEnterpriseSiemEvent(fx.config, id)).toBeNull();
    expect(() => acknowledgeEnterpriseSiemEvent(fx.config, id, "wrong-lease")).toThrow("lease changed");
    acknowledgeEnterpriseSiemEvent(fx.config, id, first!.leaseId!);
    expect(getEnterpriseSiemQueueStatus(fx.config).pending).toBe(0);
    expect(getEnterpriseSiemQueueEntry(fx.config, id)).toBeNull();
  });

  test("retains failures with exponential retry timing and reclaims expired leases", () => {
    const fx = fixture();
    const now = Date.now() + 1_000;
    const id = enqueueEnterpriseSiemEvent(fx.config, { action: "tool.attempt", outcome: "info" });
    const claim = claimEnterpriseSiemEvent(fx.config, id, now)!;
    failEnterpriseSiemEvent(fx.config, id, claim.leaseId!, new Error("temporary collector outage"));
    const failedAt = Date.now();
    const failed = getEnterpriseSiemQueueEntry(fx.config, id)!;
    expect(failed.attempts).toBe(1);
    expect(failed.lastError).toBe("temporary collector outage");
    expect(failed.nextAttemptAt).toBeGreaterThan(failedAt + 1_500);
    expect(claimEnterpriseSiemEvent(fx.config, id, now + 1_000)).toBeNull();
    const retry = claimEnterpriseSiemEvent(fx.config, id, failed.nextAttemptAt + 1)!;
    expect(retry.eventId).toBe(id);
    expect(retry.leaseId).not.toBe(claim.leaseId);
    acknowledgeEnterpriseSiemEvent(fx.config, id, retry.leaseId!);
    expect(getEnterpriseSiemQueueStatus(fx.config).pending).toBe(0);
  });

  test("recovers an expired in-flight lease after a process crash", () => {
    const fx = fixture();
    const now = Date.now() + 1_000;
    const id = enqueueEnterpriseSiemEvent(fx.config, { action: "tool.result", outcome: "success" });
    const first = claimEnterpriseSiemEvent(fx.config, id, now)!;
    expect(claimEnterpriseSiemEvent(fx.config, id, now + 29_000)).toBeNull();
    const recovered = claimEnterpriseSiemEvent(fx.config, id, now + 31_000)!;
    expect(recovered.eventId).toBe(id);
    expect(recovered.leaseId).not.toBe(first.leaseId);
    acknowledgeEnterpriseSiemEvent(fx.config, id, recovered.leaseId!);
  });

  test("refuses symlinked or group-readable outbox files", () => {
    const fx = fixture();
    const outside = join(fx.dir, "outside.json");
    writeFileSync(outside, JSON.stringify({ version: 1, events: [] }), { mode: 0o600 });
    const link = join(fx.dir, "linked.json");
    symlinkSync(outside, link);
    const symlinkConfig = { ...fx.config, siem: { ...fx.config.siem!, queueFile: link } };
    expect(() => getEnterpriseSiemQueueStatus(symlinkConfig)).toThrow("symlink");

    const publicPath = join(fx.dir, "public.json");
    writeFileSync(publicPath, JSON.stringify({ version: 1, events: [] }), { mode: 0o600 });
    chmodSync(publicPath, 0o644);
    const publicConfig = { ...fx.config, siem: { ...fx.config.siem!, queueFile: publicPath } };
    expect(() => getEnterpriseSiemQueueStatus(publicConfig)).toThrow("private regular file");
  });

  test("fails closed rather than silently resetting a corrupt outbox", () => {
    const fx = fixture();
    writeFileSync(fx.path, "{broken", { mode: 0o600 });
    expect(() => enqueueEnterpriseSiemEvent(fx.config, { action: "tool.attempt", outcome: "info" })).toThrow("corrupt");
  });
});
