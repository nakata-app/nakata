// Verification: readSession maxTail bounds the in-memory transcript.
// Run: bun test src/session/jsonl-maxTail.test.ts
import { describe, expect, it } from "bun:test";
import { appendFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSession, readSessionAsync, projectDir } from "./jsonl-store.ts";

function makeSession(n: number): { home: string; id: string } {
  const home = mkdtempSync(join(tmpdir(), "svelka-maxtail-"));
  const id = "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11";
  const dir = projectDir(home, home);
  mkdirSync(dir, { recursive: true });
  const lines: string[] = [];
  for (let i = 0; i < n; i++) {
    lines.push(
      JSON.stringify({
        type: "message",
        role: "user",
        text: `msg-${i}`,
        timestamp: 1700000000000 + i,
      }),
    );
  }
  writeFileSync(join(dir, `${id}.jsonl`), lines.join("\n") + "\n", "utf8");
  return { home, id };
}

function textOf(m: { text?: unknown }): string {
  return typeof m.text === "string" ? m.text : "";
}

describe("readSession maxTail", () => {
  it("returns all when no cap (backward compatible)", () => {
    const { home, id } = makeSession(500);
    const msgs = readSession(id, home, home);
    expect(msgs.length).toBe(500);
    expect(textOf(msgs[0] as { text?: unknown })).toBe("msg-0");
    rmSync(home, { recursive: true, force: true });
  });

  it("caps to the tail when maxTail is set", () => {
    const { home, id } = makeSession(1000);
    const msgs = readSession(id, home, home, 120);
    expect(msgs.length).toBe(120);
    // Tail: last 120 messages (indices 880..999)
    expect(textOf(msgs[0] as { text?: unknown })).toBe("msg-880");
    expect(textOf(msgs[msgs.length - 1] as { text?: unknown })).toBe("msg-999");
    rmSync(home, { recursive: true, force: true });
  });

  it("does not drop history when size is below cap", () => {
    const { home, id } = makeSession(50);
    const msgs = readSession(id, home, home, 120);
    expect(msgs.length).toBe(50);
    expect(textOf(msgs[0] as { text?: unknown })).toBe("msg-0");
    rmSync(home, { recursive: true, force: true });
  });

  it("skips an oversized line instead of loading it into the bounded tail", async () => {
    const { home, id } = makeSession(3);
    const path = join(projectDir(home, home), `${id}.jsonl`);
    appendFileSync(
      path,
      `${JSON.stringify({
        type: "message",
        role: "tool",
        text: "x".repeat(16 * 1024 * 1024 + 1),
        timestamp: 1700000009999,
      })}\n`,
      "utf8",
    );

    const msgs = readSession(id, home, home, 2);
    expect(msgs.map((m) => textOf(m as { text?: unknown }))).toEqual([
      "msg-1",
      "msg-2",
    ]);
    const asyncMsgs = await readSessionAsync(id, home, home, 2);
    expect(asyncMsgs.map((m) => textOf(m as { text?: unknown }))).toEqual([
      "msg-1",
      "msg-2",
    ]);
    rmSync(home, { recursive: true, force: true });
  });

  it("keeps UTF-8 content that crosses read chunks and skips a corrupt tail", async () => {
    const { home, id } = makeSession(2);
    const path = join(projectDir(home, home), `${id}.jsonl`);
    const text = `baş-${"🙂".repeat(40_000)}-son`;
    appendFileSync(
      path,
      `${JSON.stringify({
        type: "message",
        role: "assistant",
        text,
        timestamp: 1700000009998,
      })}\n{"type":"partial"`,
      "utf8",
    );

    expect(textOf(readSession(id, home, home, 1)[0] as { text?: unknown })).toBe(text);
    expect(
      textOf((await readSessionAsync(id, home, home, 1))[0] as { text?: unknown }),
    ).toBe(text);
    rmSync(home, { recursive: true, force: true });
  });
});
