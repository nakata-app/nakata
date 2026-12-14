import { expect, test } from "bun:test";
import { Watchdog } from "./watchdog.ts";

test("idle targets are not marked unhealthy merely because they have no output", async () => {
  const watchdog = new Watchdog({ checkIntervalMs: 60_000, recoveryActions: [] });
  watchdog.registerTarget({
    id: "idle-router", type: "router", pid: process.pid, cwd: process.cwd(),
    lastOutputAt: Date.now() - 60 * 60_000, turnCount: 0, semanticStallCount: 0, busy: false,
  });
  watchdog.start();
  await Bun.sleep(10);
  watchdog.stop();
  expect(watchdog.getState().healthy).toBe(true);
  expect(watchdog.getState().checks.output).toBe(true);
});

test("watchdog never reports an unimplemented restart as successful", async () => {
  const recoveries: boolean[] = [];
  const watchdog = new Watchdog({
    checkIntervalMs: 60_000,
    outputCheckWindowMs: 1,
    staleTaskThresholdMs: 2,
    recoveryActions: [{ type: "restart_worker", maxRetries: 1 }],
  }, { onRecovery: (_action, _target, success) => recoveries.push(success) });
  watchdog.registerTarget({
    id: "stalled-worker", type: "worker", pid: process.pid, cwd: process.cwd(),
    lastOutputAt: Date.now() - 10_000, turnCount: 0, semanticStallCount: 0, busy: true,
  });
  watchdog.start();
  await Bun.sleep(10);
  watchdog.stop();
  expect(watchdog.getState().healthy).toBe(false);
  expect(recoveries).toEqual([false]);
});
