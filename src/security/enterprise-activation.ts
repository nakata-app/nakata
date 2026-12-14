import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { nakataStateHome } from "../compat/nakata-storage.ts";
import { atomicWriteFile } from "../utils/atomic-write.ts";
import { assertNoSymlinkAncestors } from "../utils/private-path.ts";

const MAX_STATE_BYTES = 16 * 1024;
const SYMLINK_LABEL = "Enterprise activation state";

export interface EnterpriseSecurityPreference {
  configured: boolean;
  enabled: boolean;
  updatedAt?: string;
  filePath: string;
  error?: string;
}

export function enterpriseSecurityPreferencePath(): string {
  // This is an OS-user preference, not a project/profile preference. It must
  // survive workspace and Nakata profile switches on the same managed device.
  return join(nakataStateHome(homedir()), "enterprise", "activation.json");
}

function assertValidFilePath(filePath: string): void {
  if (typeof filePath !== "string" || filePath.length === 0 || filePath.includes("\0")) {
    throw new Error("Enterprise activation state path must not be empty or contain NUL bytes.");
  }
}

function ownedByCurrentUser(stat: { uid?: number }): boolean {
  return typeof process.getuid !== "function" || stat.uid === process.getuid();
}

function validateStateHome(home: string, create: boolean): void {
  assertNoSymlinkAncestors(dirname(home), SYMLINK_LABEL);
  const existing = lstatSync(home, { throwIfNoEntry: false });
  if (!existing && create) mkdirSync(home, { recursive: true, mode: 0o700 });
  const stat = lstatSync(home);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error("Nakata state home must be a real directory, not a symlink.");
  }
  if (!ownedByCurrentUser(stat)) {
    throw new Error("Nakata state home must be owned by the current Nakata user.");
  }
  if ((stat.mode & 0o022) !== 0) {
    throw new Error("Nakata state home must not be group/world writable.");
  }
}

function validatePrivateDirectory(directory: string, create: boolean): void {
  validateStateHome(dirname(directory), create);
  const existing = lstatSync(directory, { throwIfNoEntry: false });
  if (!existing && create) mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error("Enterprise activation directory must be a real directory, not a symlink.");
  }
  if (!ownedByCurrentUser(stat)) {
    throw new Error("Enterprise activation directory must be owned by the current Nakata user.");
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new Error("Enterprise activation directory permissions must be 0700.");
  }
}

function readStateFile(filePath: string): EnterpriseSecurityPreference {
  try {
    assertValidFilePath(filePath);
    validatePrivateDirectory(dirname(filePath), false);
    const before = lstatSync(filePath);
    if (before.isSymbolicLink() || !before.isFile()) {
      throw new Error("Enterprise activation state must be a regular non-symlink file.");
    }
    if (!ownedByCurrentUser(before)) {
      throw new Error("Enterprise activation state must be owned by the current Nakata user.");
    }
    if ((before.mode & 0o077) !== 0) {
      throw new Error("Enterprise activation state permissions must be 0600.");
    }
    if (before.size > MAX_STATE_BYTES) {
      throw new Error("Enterprise activation state exceeds the size limit.");
    }
    assertNoSymlinkAncestors(filePath, SYMLINK_LABEL);
    const fd = openSync(
      filePath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    let bytes: Buffer;
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || !ownedByCurrentUser(opened) || (opened.mode & 0o077) !== 0 || opened.size > MAX_STATE_BYTES) {
        throw new Error("Enterprise activation state changed or became unsafe while opening.");
      }
      const buffer = Buffer.allocUnsafe(MAX_STATE_BYTES + 1);
      let total = 0;
      while (total < buffer.length) {
        const count = readSync(fd, buffer, total, buffer.length - total, null);
        if (count === 0) break;
        total += count;
      }
      if (total > MAX_STATE_BYTES) {
        throw new Error("Enterprise activation state exceeds the size limit.");
      }
      bytes = buffer.subarray(0, total);
    } finally {
      closeSync(fd);
    }
    const parsed: unknown = JSON.parse(bytes.toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Enterprise activation state must be a JSON object.");
    }
    const value = parsed as Record<string, unknown>;
    if (Object.keys(value).some(key => !["version", "enabled", "updatedAt"].includes(key)) ||
        value.version !== 1 || typeof value.enabled !== "boolean" ||
        typeof value.updatedAt !== "string" || !Number.isFinite(Date.parse(value.updatedAt))) {
      throw new Error("Enterprise activation state has an unsupported or invalid schema.");
    }
    return { configured: true, enabled: value.enabled, updatedAt: value.updatedAt, filePath };
  } catch (error) {
    return {
      configured: true,
      enabled: false,
      filePath,
      error: error instanceof Error ? error.message : "Enterprise activation state could not be read.",
    };
  }
}

export function readEnterpriseSecurityPreference(
  filePath: string = enterpriseSecurityPreferencePath(),
): EnterpriseSecurityPreference {
  try {
    assertValidFilePath(filePath);
    assertNoSymlinkAncestors(dirname(dirname(dirname(filePath))), SYMLINK_LABEL);
  } catch (error) {
    return {
      configured: true,
      enabled: false,
      filePath,
      error: error instanceof Error ? error.message : "Enterprise activation state path is unsafe.",
    };
  }
  const stateHome = dirname(dirname(filePath));
  if (!lstatSync(stateHome, { throwIfNoEntry: false })) {
    return { configured: false, enabled: false, filePath };
  }
  try {
    validateStateHome(stateHome, false);
  } catch (error) {
    return {
      configured: true,
      enabled: false,
      filePath,
      error: error instanceof Error ? error.message : "Nakata state home is unsafe.",
    };
  }
  const directory = dirname(filePath);
  if (!lstatSync(directory, { throwIfNoEntry: false })) {
    return { configured: false, enabled: false, filePath };
  }
  try {
    validatePrivateDirectory(directory, false);
  } catch (error) {
    return {
      configured: true,
      enabled: false,
      filePath,
      error: error instanceof Error ? error.message : "Enterprise activation directory is unsafe.",
    };
  }
  if (!lstatSync(filePath, { throwIfNoEntry: false })) {
    return { configured: false, enabled: false, filePath };
  }
  return readStateFile(filePath);
}

export function setEnterpriseSecurityPreference(
  enabled: boolean,
  filePath: string = enterpriseSecurityPreferencePath(),
): EnterpriseSecurityPreference {
  assertValidFilePath(filePath);
  const directory = dirname(filePath);
  validatePrivateDirectory(directory, true);
  const current = lstatSync(filePath, { throwIfNoEntry: false });
  if (current) {
    if (current.isSymbolicLink() || !current.isFile()) {
      throw new Error("Enterprise activation state must be a regular non-symlink file.");
    }
    if (!ownedByCurrentUser(current)) {
      throw new Error("Enterprise activation state must be owned by the current Nakata user.");
    }
    if ((current.mode & 0o077) !== 0) {
      throw new Error("Enterprise activation state permissions must be 0600.");
    }
    if (current.size > MAX_STATE_BYTES) {
      throw new Error("Enterprise activation state exceeds the size limit.");
    }
    // A safe but malformed state file may be repaired by an explicit user choice.
    // Ownership, file type and permissions are checked before the atomic replace.
  }
  assertNoSymlinkAncestors(filePath, SYMLINK_LABEL);
  const updatedAt = new Date().toISOString();
  atomicWriteFile(filePath, `${JSON.stringify({ version: 1, enabled, updatedAt }, null, 2)}\n`);
  return readStateFile(filePath);
}
