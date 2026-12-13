import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildMcpSpawnSpec, getMcpSecurityStatus, resolveMcpSecurityMode } from "./security-proxy.ts";
import type { McpServerConfig } from "./types.ts";
const config: McpServerConfig = { name: "drive", command: "node", args: ["server.mjs"], env: {} };
let dirs: string[] = [];
afterEach(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); dirs = []; });
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "nakata-blue-team-"));
  dirs.push(dir);
  const pipelock = join(dir, "pipelock"), policy = join(dir, "policy.yaml"), evidence = join(dir, "evidence");
  writeFileSync(pipelock, ["#!/bin/sh", "exit 0", ""].join(String.fromCharCode(10)), { mode: 0o700 });
  chmodSync(pipelock, 0o700);
  writeFileSync(policy, "mode: balanced");
  return { pipelock, policy, evidence };
}
describe("MCP Pipelock spawn policy", () => {
  test("defaults to enforce and only explicit monitor softens it", () => {
    expect(resolveMcpSecurityMode({})).toBe("enforce");
    expect(resolveMcpSecurityMode({ NAKATA_BLUE_TEAM_MODE: "monitor" })).toBe("monitor");
    expect(resolveMcpSecurityMode({ NAKATA_BLUE_TEAM_MODE: "off" })).toBe("enforce");
  });
  test("wraps MCP stdio and keeps environment values out of argv", () => {
    const f = fixture(), secret = "private-secret-value";
    const spec = buildMcpSpawnSpec(config, { PATH: "/usr/bin", DRIVE_TOKEN: secret }, {
      pipelockPath: f.pipelock, enforceConfigPath: f.policy, evidenceDir: f.evidence, securityMode: "enforce",
    });
    expect(spec.protected).toBe(true);
    expect(spec.mode).toBe("enforce");
    expect(spec.command).toBe(f.pipelock);
    expect(spec.args).toContain("--config");
    expect(spec.args).toContain(f.policy);
    expect(spec.args).toContain("--capture-output");
    expect(spec.args).toContain(f.evidence);
    expect(spec.args).toContain("DRIVE_TOKEN");
    expect(spec.args).not.toContain("HOME");
    expect(spec.args).not.toContain(secret);
    expect(spec.args.slice(spec.args.indexOf("--") + 1)).toEqual(["node", "server.mjs"]);
  });
  test("uses monitor policy only when explicitly selected", () => {
    const f = fixture(), monitor = join(dirs[0]!, "monitor.yaml");
    writeFileSync(monitor, "mode: balanced");
    const spec = buildMcpSpawnSpec(config, {}, {
      pipelockPath: f.pipelock, monitorConfigPath: monitor, evidenceDir: f.evidence, securityMode: "monitor",
    });
    expect(spec.args[spec.args.indexOf("--config") + 1]).toBe(monitor);
  });
  test("off is available only as an explicit test injection", () => {
    const spec = buildMcpSpawnSpec(config, { PATH: "/usr/bin" }, { securityMode: "off" });
    expect(spec.protected).toBe(false);
    expect(spec.command).toBe("node");
    expect(spec.args).toEqual(["server.mjs"]);
  });
  test("missing Pipelock refuses an unprotected spawn", () => {
    const f = fixture();
    expect(() => buildMcpSpawnSpec(config, {}, {
      pipelockPath: join(dirs[0]!, "missing"), enforceConfigPath: f.policy, evidenceDir: f.evidence,
    })).toThrow(/fail-closed.*Pipelock executable/);
  });
  test("missing policy refuses an unprotected spawn", () => {
    const f = fixture();
    expect(() => buildMcpSpawnSpec(config, {}, {
      pipelockPath: f.pipelock, enforceConfigPath: join(dirs[0]!, "missing.yaml"), evidenceDir: f.evidence,
    })).toThrow(/fail-closed.*policy/);
  });
});

describe("MCP Blue Team doctor status", () => {
  test("reports valid paths and a not-yet-created evidence directory as ready-to-create", () => {
    const f = fixture();
    const status = getMcpSecurityStatus({
      pipelockPath: f.pipelock,
      enforceConfigPath: f.policy,
      evidenceDir: f.evidence,
      env: {},
    });
    expect(status.mode).toBe("enforce");
    expect(status.pipelockReady).toBe(true);
    expect(status.policyReady).toBe(true);
    expect(status.evidenceDirState).toBe("missing");
    expect(status.ready).toBe(true);
  });
  test("reports a missing binary and symlinked evidence directory as unsafe", () => {
    const f = fixture();
    const target = join(dirs[0]!, "real-evidence");
    writeFileSync(target, "not a directory");
    symlinkSync(target, f.evidence);
    const status = getMcpSecurityStatus({
      pipelockPath: join(dirs[0]!, "missing"),
      enforceConfigPath: f.policy,
      evidenceDir: f.evidence,
      env: {},
    });
    expect(status.pipelockReady).toBe(false);
    expect(status.evidenceDirState).toBe("unsafe");
    expect(status.ready).toBe(false);
  });
});
