import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { normalizeProposalPayload } from "./chatgpt-proposer.ts";

const base = { architecture: "Bounded proposal validation", mechanism: "Validate schema and scope" };

describe("Harness² ChatGPT proposal contract", () => {
  test("preserves arrays of strings", () => {
    expect(normalizeProposalPayload({ ...base, files: ["a.ts", "b.ts"], expectedEffects: ["safer"], risks: ["latency"] })).toEqual({
      ...base, files: ["a.ts", "b.ts"], expectedEffects: ["safer"], risks: ["latency"],
    });
  });

  test("normalizes single strings to one-item arrays", () => {
    expect(normalizeProposalPayload({ ...base, files: "a.ts", expectedEffects: "safer", risks: "latency" })).toEqual({
      ...base, files: ["a.ts"], expectedEffects: ["safer"], risks: ["latency"],
    });
  });

  test("rejects missing fields and non-string array members", () => {
    expect(() => normalizeProposalPayload({ ...base, files: ["a.ts", 4], expectedEffects: [], risks: [] })).toThrow("Invalid Harness² proposal schema");
    expect(() => normalizeProposalPayload({ ...base, files: [], expectedEffects: [], risks: null })).toThrow("Invalid Harness² proposal schema");
    expect(() => normalizeProposalPayload(null)).toThrow("Invalid Harness² proposal schema");
  });
});

describe("Harness² ChatGPT proposer stdout decoding", () => {
  test("keeps a UTF-8 char split across stdout chunks intact", async () => {
    const reply = JSON.stringify({
      architecture: "ağb",
      mechanism: "m",
      files: ["a.ts"],
      expectedEffects: ["e"],
      risks: ["r"],
    });
    const spawnImpl = (() => {
      const child = new EventEmitter() as EventEmitter & {
        stdin: { write: () => void; end: () => void };
        stdout: EventEmitter;
        stderr: EventEmitter;
        kill: () => void;
      };
      child.stdin = { write: () => {}, end: () => {} };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      setTimeout(() => {
        const payload = Buffer.from(`${JSON.stringify({ ok: true, reply })}\n`, "utf8");
        const idx = payload.indexOf(Buffer.from("ğ", "utf8"));
        child.stdout.emit("data", payload.subarray(0, idx + 1));
        child.stdout.emit("data", payload.subarray(idx + 1));
        child.emit("close", 0);
      }, 5);
      return child;
    }) as never;
    const { proposeWithChatGpt } = await import("./chatgpt-proposer.ts");
    const proposal = await proposeWithChatGpt("goal", { spawnImpl, helperBin: "/bin/true", timeoutMs: 10_000 });
    expect(proposal.architecture).toBe("ağb");
    expect(proposal.architecture).not.toContain("\uFFFD");
  });
});
