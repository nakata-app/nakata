import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readOutboxRecord, sendDurable } from "./wire-outbox.ts";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

function fakeWire(dir: string, id: string): string {
  const bin = join(dir, "wire");
  writeFileSync(bin, [
    "#!/bin/sh",
    'if [ "$1" = "send" ]; then',
    `  echo '${JSON.stringify({ type: "encrypted", id, from: "peer-a", to: "peer-b", ciphertext: "x", timestamp: "2026-09-16T00:00:00Z", sig: "x" })}'`,
    "  exit 0",
    "fi",
    "exit 1",
  ].join("\n"));
  chmodSync(bin, 0o700);
  return bin;
}

function failNetwork(): void {
  // @ts-expect-error deliberate fetch override for persistence-only tests
  globalThis.fetch = async () => { throw new Error("offline"); };
}

async function sendOnce(home: string, wireBin: string) {
  return sendDurable({
    from: "peer-a",
    to: "peer-b",
    message: "persist this",
    relay: "http://127.0.0.1:9741",
    home,
    wireBin,
    maxAttempts: 1,
  });
}

describe("wire outbox path boundaries", () => {
  test("hashes a path-like envelope id while preserving the logical id", async () => {
    const home = mkdtempSync(join(tmpdir(), "wire-outbox-boundary-"));
    try {
      const id = "../../escape/outbox";
      const wireBin = fakeWire(home, id);
      failNetwork();
      const result = await sendOnce(home, wireBin);

      expect(result.state).toBe("queued");
      expect(result.id).toBe(id);
      expect(readOutboxRecord(id, home)?.id).toBe(id);
      const files = readdirSync(join(home, ".svelka", "wire-outbox"));
      expect(files).toHaveLength(1);
      expect(files[0]).toMatch(/^id-[a-f0-9]{64}\.json$/);
      expect(existsSync(join(home, "escape", "outbox.json"))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("refuses a symlinked outbox directory without writing through it", async () => {
    const root = mkdtempSync(join(tmpdir(), "wire-outbox-symlink-dir-"));
    const home = join(root, "home");
    const outside = join(root, "outside");
    try {
      mkdirSync(join(home, ".svelka"), { recursive: true });
      mkdirSync(outside, { recursive: true });
      symlinkSync(outside, join(home, ".svelka", "wire-outbox"), "dir");
      const wireBin = fakeWire(root, "safe-id");
      failNetwork();

      let error: unknown;
      try { await sendOnce(home, wireBin); } catch (caught) { error = caught; }
      expect(String(error)).toContain("wire outbox refuses symlink");
      expect(readdirSync(outside)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("refuses a record-file symlink introduced after a queued send", async () => {
    const root = mkdtempSync(join(tmpdir(), "wire-outbox-symlink-file-"));
    const outside = join(root, "outside.json");
    try {
      const wireBin = fakeWire(root, "safe-id");
      failNetwork();
      const first = await sendOnce(root, wireBin);
      expect(first.state).toBe("queued");
      const path = join(root, ".svelka", "wire-outbox", "safe-id.json");
      unlinkSync(path);
      writeFileSync(outside, "sentinel\n", "utf8");
      symlinkSync(outside, path);

      let error: unknown;
      try { await sendOnce(root, wireBin); } catch (caught) { error = caught; }
      expect(String(error)).toContain("wire outbox refuses symlink");
      expect(readFileSync(outside, "utf8")).toBe("sentinel\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
