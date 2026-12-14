import { describe, expect, test } from "bun:test";
import type { ExecutionSpec } from "./types.ts";

describe("ExecutionSpec", () => {
  test("declares the complete execution environment without lifecycle state", () => {
    const spec: ExecutionSpec = {
      goal: "fix the failing test",
      workspace: { cwd: "/repo", repo: "github.com/example/repo", branch: "main" },
      model: { provider: "openai", model: "gpt-test" },
      tools: { mcp: ["git"], allow: ["read_file", "write_file"] },
      network: { egress: ["api.openai.com:443", "github.com:443"] },
      verification: { requireEvidence: true },
      recovery: { resumable: true },
    };
    expect(spec.goal).toBe("fix the failing test");
    expect(spec.workspace.branch).toBe("main");
    expect(spec.model.provider).toBe("openai");
    expect(spec.tools.mcp).toEqual(["git"]);
    expect(spec.network?.egress).toContain("github.com:443");
    expect(spec.verification?.requireEvidence).toBe(true);
    expect(spec.recovery?.resumable).toBe(true);
  });

  test("does not encode runtime lifecycle or completion state", () => {
    const keys = Object.keys({
      goal: "x",
      workspace: { cwd: "/repo" },
      model: { provider: "p", model: "m" },
      tools: {},
    } satisfies ExecutionSpec);
    expect(keys).not.toContain("status");
    expect(keys).not.toContain("outcome");
    expect(keys).not.toContain("cursor");
    expect(keys).not.toContain("evidence");
  });
});
