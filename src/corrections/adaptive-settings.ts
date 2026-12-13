import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { runtimeHome } from "../profile/runtime.ts";
import { assertPrivateMetadataPath } from "./private-metadata-path.ts";

interface AdaptiveSettings { version: 1; enabled: boolean }
const MAX_ADAPTIVE_SETTINGS_BYTES = 4 * 1024;
function settingsPath(home: string): string { return join(home, ".svelka", "corrections", "adaptive-settings.json"); }
function fsyncFile(file: string): void { const fd = openSync(file, "r"); try { fsyncSync(fd); } finally { closeSync(fd); } }
function fsyncDir(dir: string): void { try { const fd = openSync(dir, "r"); try { fsyncSync(fd); } finally { closeSync(fd); } } catch { /* unsupported directory fsync is best-effort */ } }
function readSettingsTextBounded(target: string): string | undefined {
  const fd = openSync(target, "r");
  try {
    const before = fstatSync(fd);
    const lexical = lstatSync(target);
    if (!before.isFile() || !lexical.isFile() || before.dev !== lexical.dev || before.ino !== lexical.ino || before.size > MAX_ADAPTIVE_SETTINGS_BYTES) {
      return undefined;
    }
    const size = Math.max(0, Math.floor(before.size));
    const buffer = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const count = readSync(fd, buffer, offset, size - offset, null);
      if (count === 0) break;
      offset += count;
    }
    const after = fstatSync(fd);
    if (offset !== size || after.size !== before.size || after.dev !== before.dev || after.ino !== before.ino) return undefined;
    return buffer.toString("utf8");
  } finally {
    closeSync(fd);
  }
}
function readEnabled(home: string): boolean | undefined {
  const target = settingsPath(home);
  try {
    assertPrivateMetadataPath(home, target);
  } catch {
    // A redirected metadata path must fail closed: do not make a provider call
    // because an attacker-controlled symlink hid or replaced the opt-out file.
    return false;
  }
  if (!existsSync(target)) return undefined;
  try {
    const raw = readSettingsTextBounded(target);
    if (raw === undefined) return false;
    const value = JSON.parse(raw) as Partial<AdaptiveSettings>;
    return value.version === 1 && typeof value.enabled === "boolean" ? value.enabled : false;
  } catch {
    // Existing corrupt/invalid/oversized settings fail closed instead of silently
    // enabling background provider calls or forcing an unbounded startup read.
    return false;
  }
}

export function adaptiveLearningEnabled(home?: string): boolean {
  const activeHome = home ?? runtimeHome();
  const current = readEnabled(activeHome);
  if (current !== undefined) return current;

  // Before profile/runtime-home support, adaptive settings always lived under
  // the OS home. Preserve an explicit legacy opt-out when implicit runtimeHome()
  // points elsewhere. Explicit `home` callers remain fully isolated test/store
  // namespaces and never fall through to ambient user state.
  if (home === undefined) {
    const legacyHome = homedir();
    if (activeHome !== legacyHome) {
      const legacy = readEnabled(legacyHome);
      if (legacy !== undefined) return legacy;
    }
  }
  return true;
}

export function setAdaptiveLearningEnabled(enabled: boolean, home?: string): void {
  const activeHome = home ?? runtimeHome();
  const target = settingsPath(activeHome);
  const dir = dirname(target);
  assertPrivateMetadataPath(activeHome, target);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertPrivateMetadataPath(activeHome, target);
  chmodSync(dir, 0o700);
  // The setting is one last-writer-wins boolean, so no read/merge lock is needed,
  // but temp paths still must be unique under same-process concurrent writes.
  const temp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ version: 1, enabled })}\n`, { mode: 0o600 });
  fsyncFile(temp);
  renameSync(temp, target);
  chmodSync(target, 0o600);
  fsyncDir(dir);
}
