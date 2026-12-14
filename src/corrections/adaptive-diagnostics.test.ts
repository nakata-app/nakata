import { describe, expect, test } from "bun:test";
import { AdaptiveDiagnostics } from "./adaptive-diagnostics.ts";

describe("adaptive diagnostics", () => {
  test("keeps a bounded inspectable event tail", () => {
    const d = new AdaptiveDiagnostics(2);
    d.record({ kind: "learner_triggered", source: "live" });
    d.record({ kind: "candidates_proposed", count: 2 });
    d.record({ kind: "processing_cursor", cursor: "abc" });
    const rows = d.snapshot();
    expect(rows).toHaveLength(2);
    expect(rows[1]?.kind).toBe("processing_cursor");
  });

  test("drops arbitrary diagnostic detail instead of retaining private text", () => {
    const d = new AdaptiveDiagnostics();
    d.record({ kind: "learner_failure", detail: "private user-authored text" });
    const [row] = d.snapshot();
    expect(row?.kind).toBe("learner_failure");
    expect(row?.detail).toBeUndefined();
    expect(JSON.stringify(row)).not.toContain("private user-authored text");
  });
});
