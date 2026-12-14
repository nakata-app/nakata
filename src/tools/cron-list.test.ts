import { describe, expect, test } from "bun:test";
import { launchctlJobState } from "./cron-list.ts";

const LABEL = "com.nakata.cron.daily-report";

describe("CronList launchd terminal state", () => {
  test("reports a currently running job", () => {
    expect(launchctlJobState(`PID\tStatus\tLabel\n4242\t0\t${LABEL}\n`, LABEL))
      .toBe("loaded · running pid 4242");
  });

  test("reports the terminal exit status after a job stops", () => {
    expect(launchctlJobState(`PID\tStatus\tLabel\n-\t0\t${LABEL}\n`, LABEL))
      .toBe("loaded · last exit 0");
    expect(launchctlJobState(`PID\tStatus\tLabel\n-\t1\t${LABEL}\n`, LABEL))
      .toBe("loaded · last exit 1");
  });

  test("reports signal termination and distinguishes an unloaded job", () => {
    expect(launchctlJobState(`PID\tStatus\tLabel\n-\t-9\t${LABEL}\n`, LABEL))
      .toBe("loaded · last signal 9");
    expect(launchctlJobState("PID\tStatus\tLabel\n", LABEL)).toBe("not loaded");
  });
});
