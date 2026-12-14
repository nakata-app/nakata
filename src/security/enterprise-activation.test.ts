import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { enterpriseSecurityPreferencePath, readEnterpriseSecurityPreference, setEnterpriseSecurityPreference } from "./enterprise-activation.ts";

let temporaryDirectory = "";
function statePath(): string {
  temporaryDirectory = mkdtempSync(join(tmpdir(), "nakata-enterprise-activation-"));
  return join(temporaryDirectory, "enterprise", "activation.json");
}
afterEach(() => {
  if (temporaryDirectory) rmSync(temporaryDirectory, { recursive: true, force: true });
  temporaryDirectory = "";
});

describe("Persistent Enterprise Security preference", () => {
  test("uses one OS-user preference across Nakata profile runtime homes", () => {
    const previous = process.env.NAKATA_RUNTIME_HOME;
    try {
      process.env.NAKATA_RUNTIME_HOME = join(tmpdir(), "profile-home-a");
      const first = enterpriseSecurityPreferencePath();
      process.env.NAKATA_RUNTIME_HOME = join(tmpdir(), "profile-home-b");
      const second = enterpriseSecurityPreferencePath();
      expect(first).toBe(second);
      expect(first).toBe(join(homedir(), ".nakata", "enterprise", "activation.json"));
    } finally {
      if (previous === undefined) delete process.env.NAKATA_RUNTIME_HOME;
      else process.env.NAKATA_RUNTIME_HOME = previous;
    }
  });

  test("defaults to disabled without creating a settings-file entry", () => {
    const path = statePath();
    expect(readEnterpriseSecurityPreference(path)).toMatchObject({ configured: false, enabled: false, filePath: path });
  });

  test("remembers an explicit enable across reads and writes private state", () => {
    const path = statePath();
    const enabled = setEnterpriseSecurityPreference(true, path);
    expect(enabled).toMatchObject({ configured: true, enabled: true });
    expect(readEnterpriseSecurityPreference(path)).toMatchObject({ configured: true, enabled: true });
    expect((statSync(path).mode & 0o777)).toBe(0o600);
    expect((statSync(join(temporaryDirectory, "enterprise")).mode & 0o777)).toBe(0o700);
  });

  test("remembers an explicit disable as an override rather than forgetting the choice", () => {
    const path = statePath();
    setEnterpriseSecurityPreference(true, path);
    const disabled = setEnterpriseSecurityPreference(false, path);
    expect(disabled).toMatchObject({ configured: true, enabled: false });
    expect(readEnterpriseSecurityPreference(path)).toMatchObject({ configured: true, enabled: false });
  });

  test("fails closed when the saved state has an invalid schema", () => {
    const path = statePath();
    mkdirSync(join(temporaryDirectory, "enterprise"), { mode: 0o700 });
    writeFileSync(path, JSON.stringify({ version: 1, enabled: "yes" }), { mode: 0o600 });
    chmodSync(path, 0o600);
    expect(readEnterpriseSecurityPreference(path)).toMatchObject({ configured: true, enabled: false });
    expect(readEnterpriseSecurityPreference(path).error).toContain("unsupported or invalid schema");
  });

  test("repairs malformed but safely owned state after an explicit disable", () => {
    const path = statePath();
    mkdirSync(join(temporaryDirectory, "enterprise"), { mode: 0o700 });
    writeFileSync(path, "not-json", { mode: 0o600 });
    chmodSync(path, 0o600);
    expect(readEnterpriseSecurityPreference(path).error).toContain("JSON");
    expect(setEnterpriseSecurityPreference(false, path)).toMatchObject({ configured: true, enabled: false });
    expect(readEnterpriseSecurityPreference(path)).toMatchObject({ configured: true, enabled: false });
  });

  test("rejects a symlink activation file", () => {
    const path = statePath();
    mkdirSync(join(temporaryDirectory, "enterprise"), { mode: 0o700 });
    const target = join(temporaryDirectory, "target.json");
    writeFileSync(target, JSON.stringify({ version: 1, enabled: true, updatedAt: new Date().toISOString() }), { mode: 0o600 });
    symlinkSync(target, path);
    expect(readEnterpriseSecurityPreference(path).error).toContain("non-symlink");
    expect(() => setEnterpriseSecurityPreference(false, path)).toThrow();
  });

  test("rejects a symlinked Nakata state home instead of forgetting an enabled choice", () => {
    const realHome = mkdtempSync(join(tmpdir(), "nakata-enterprise-real-home-"));
    const aliasHome = join(temporaryDirectory = mkdtempSync(join(tmpdir(), "nakata-enterprise-alias-home-")), "alias");
    symlinkSync(realHome, aliasHome);
    const path = join(aliasHome, "enterprise", "activation.json");
    expect(readEnterpriseSecurityPreference(path).error).toContain("must be a real directory");
    expect(() => setEnterpriseSecurityPreference(true, path)).toThrow("must be a real directory");
    rmSync(realHome, { recursive: true, force: true });
  });

  test("rejects group/world-readable activation state", () => {
    const path = statePath();
    mkdirSync(join(temporaryDirectory, "enterprise"), { mode: 0o700 });
    writeFileSync(path, JSON.stringify({ version: 1, enabled: true, updatedAt: new Date().toISOString() }), { mode: 0o644 });
    chmodSync(path, 0o644);
    expect(readEnterpriseSecurityPreference(path).error).toContain("permissions must be 0600");
  });
});
