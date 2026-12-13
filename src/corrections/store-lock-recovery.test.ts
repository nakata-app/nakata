import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { correctionStoreDir, storeSalt } from "./store.ts";

function deadOwner(): { pid: number; token: string } {
  const child = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  if (typeof child.pid !== "number") throw new Error("failed to create dead correction-store owner");
  return { pid: child.pid, token: `dead-${child.pid}` };
}

test("correction store delegates stale recovery to the serialized directory lock", () => {
  const home = mkdtempSync(join(tmpdir(), "taste-store-lock-recovery-"));
  const lock = join(correctionStoreDir(home), ".state.lock");
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, "owner.json"), JSON.stringify(deadOwner()));
  writeFileSync(join(lock, ".recovery.json"), JSON.stringify(deadOwner()));

  try {
    expect(storeSalt({ home })).toHaveLength(32);
    expect(existsSync(lock)).toBe(false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
