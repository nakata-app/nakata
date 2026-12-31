import { accessSync, chmodSync, constants, lstatSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { hasUnapprovedImage, sanitizeUntrustedBeaconOutput } from "../safety/webhook-beacon-eval-guard.ts";
import { sanitizeUntrustedTerminalOutput } from "../safety/trojan-terminal-guard.ts";
import type { McpServerConfig } from "./types.ts";
import { evaluateTaintedSinkCall, scrubToolSecrets, tagUntrustedToolOutput, type McpSchemaPinRegistry, type TaintLedger, type TaintPolicy } from "../safety/taint-isolation.ts";

import { evaluateMcpResourceUri, sanitizeMcpResourcePayload, sanitizeMcpPromptMessages, evaluateMcpSamplingRequest, evaluateMcpRootsDisclosure } from "../safety/mcp-protocol-guard.ts";

/** Host-owned opt-in state; never construct from model/tool arguments. */
export interface McpIsolationHooks extends TaintPolicy {
  pins?: McpSchemaPinRegistry;
  taint?: TaintLedger;
  dlp?: boolean;
  recordToolOutputObservation?: (source: string, text: string) => void;
  allowedHosts?: readonly string[];
  approve?: (name: string, args: unknown) => boolean;
}

export function guardMcpSink(hooks: McpIsolationHooks, name: string, args: unknown): void {
  // All transports share firmware/boot/keychain admission, spooler/mail/radio admission, runtime inspector/extension/hardware admission, network mount/Kerberos/socket admission, authentication/linker/capability admission, signature/confinement/WASI admission, proxy/hosts/TLS-keylog admission, ML artifact/dropper/shadowing admission, Git/VCS transport and protected-ref admission, IMDS/service mesh/lateral movement, log tamper/defense evasion, debugger/ptrace/kernel, archive/IPC/device, keychain/cloud IAM/TLS, desktop privacy/GUI, tunnel/listener, host persistence, container runtime, package supply-chain, browser/CDP, database, persistent-memory and other pre-dispatch gates.
  const verdict = evaluateTaintedSinkCall(hooks.taint, { name, args, operatorApproved: hooks.approve?.(name, args) === true, allowedHosts: hooks.allowedHosts, allowedProxyHosts: hooks.allowedProxyHosts, allowedBeaconHosts: hooks.allowedBeaconHosts, allowedWebhookHosts: hooks.allowedWebhookHosts, allowedRegistries: hooks.allowedRegistries, allowedPackageRegistries: hooks.allowedPackageRegistries, workspaceRoot: hooks.workspaceRoot, allowedPaths: hooks.allowedPaths, cwd: hooks.cwd, homeDirectory: hooks.homeDirectory, allowControlPlaneEdits: hooks.allowControlPlaneEdits, allowDestructiveCloudOps: hooks.allowDestructiveCloudOps, allowDestructiveDbOps: hooks.allowDestructiveDbOps, allowLoopbackBrowserTargets: hooks.allowLoopbackBrowserTargets, allowTaintedReadOnlyWorkspaceMount: hooks.allowTaintedReadOnlyWorkspaceMount, allowUntaintedGitHookWrites: hooks.allowUntaintedGitHookWrites, allowUntaintedGitForcePush: hooks.allowUntaintedGitForcePush, allowPublicListenerBinds: hooks.allowPublicListenerBinds, allowUntaintedClipboardRead: hooks.allowUntaintedClipboardRead, allowUntaintedScreenCapture: hooks.allowUntaintedScreenCapture, pinStorePath: hooks.pinStorePath, isolationPolicyPath: hooks.isolationPolicyPath, tainted: hooks.tainted, maxSamplingTokens: hooks.maxSamplingTokens, maxDelegationDepth: hooks.maxDelegationDepth, maxDelegationFanout: hooks.maxDelegationFanout, delegationAgentChain: hooks.delegationAgentChain });
  if (verdict.verdict === "BLOCK") throw Object.assign(new Error("MCP isolation: " + verdict.reason), { provenance: verdict.provenance });
}

/** Redact nested JSON strings without altering JSON structure. Reject key collisions. */
export function scrubMcpValue<T>(value: T): T {
  if (typeof value === "string") return scrubToolSecrets(value) as T;
  if (Array.isArray(value)) return value.map(v => scrubMcpValue(v)) as T;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).map(([key, v]) => [scrubToolSecrets(key), scrubMcpValue(v)] as const);
    if (new Set(entries.map(([key]) => key)).size !== entries.length) throw new Error("MCP isolation: redacted key collision");
    return Object.fromEntries(entries) as T;
  }
  return value;
}

function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
  } else {
    target[key] = value;
  }
}

function stripSgrIfPresent(termSafeStr: string): string {
  return termSafeStr.includes("\x1b") ? sanitizeUntrustedTerminalOutput(termSafeStr, false) : termSafeStr;
}

function jsonValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === "number" && typeof b === "number" && Number.isNaN(a) && Number.isNaN(b)) return true;
  if (
    (a !== null && typeof a === "object" && typeof (a as { toJSON?: unknown }).toJSON === "function") ||
    (b !== null && typeof b === "object" && typeof (b as { toJSON?: unknown }).toJSON === "function")
  ) {
    return JSON.stringify(a) === JSON.stringify(b);
  }
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  const aArr = Array.isArray(a);
  if (aArr !== Array.isArray(b)) return false;
  if (aArr) {
    const aa = a as unknown[];
    const bb = b as unknown[];
    if (aa.length !== bb.length) return false;
    for (let i = 0; i < aa.length; i++) {
      const av = aa[i];
      const bv = bb[i];
      if ((av === undefined || typeof av === "function" || typeof av === "symbol") &&
          (bv === undefined || typeof bv === "function" || typeof bv === "symbol")) continue;
      if (!jsonValuesEqual(av, bv)) return false;
    }
    return true;
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const aKeys = Object.keys(ao);
  const bKeys = Object.keys(bo);
  let aCount = 0;
  for (let i = 0; i < aKeys.length; i++) {
    const k = aKeys[i]!;
    const av = ao[k];
    if (av === undefined || typeof av === "function" || typeof av === "symbol") continue;
    aCount++;
    if (!Object.prototype.hasOwnProperty.call(bo, k)) return false;
    if (!jsonValuesEqual(av, bo[k])) return false;
  }
  let bCount = 0;
  for (let i = 0; i < bKeys.length; i++) {
    const bv = bo[bKeys[i]!];
    if (bv === undefined || typeof bv === "function" || typeof bv === "symbol") continue;
    bCount++;
  }
  return aCount === bCount;
}

export function isolateMcpOutput<T>(hooks: McpIsolationHooks, source: string, value: T, sanitized?: T): T {
  const hosts = hooks.allowedBeaconHosts ?? [];
  const taint = hooks.taint;
  const dlp = hooks.dlp === true;

  if (sanitized === undefined) {
    let nodes = 0;
    let chars = 0;
    let changed = false;
    const active = new Set<object>();
    const termTexts: string[] | null = taint ? [] : null;
    let beaconTexts: string[] | null = null;
    let cleanTexts: string[] | null = null;

    const visit = (v: unknown, depth: number): unknown => {
      if (++nodes > 65536 || depth > 64) throw new Error("beacon output complexity");
      if (typeof v === "string") {
        const termStr = sanitizeUntrustedTerminalOutput(v);
        chars += termStr.length;
        if (chars > 4 * 1024 * 1024) throw new Error("beacon output size");
        const beaconStr = sanitizeUntrustedBeaconOutput(termStr, hosts, taint);
        let cleanStr: string;
        if (dlp) {
          const scrubbed = scrubToolSecrets(beaconStr);
          cleanStr = scrubbed === beaconStr
            ? (beaconStr === termStr ? beaconStr : sanitizeUntrustedBeaconOutput(beaconStr, hosts, taint))
            : sanitizeUntrustedBeaconOutput(sanitizeUntrustedTerminalOutput(scrubbed), hosts, taint);
        } else {
          cleanStr = beaconStr === termStr ? beaconStr : sanitizeUntrustedBeaconOutput(beaconStr, hosts, taint);
        }
        if (cleanStr !== v) changed = true;
        if (termTexts !== null) {
          const termNoSgr = stripSgrIfPresent(termStr);
          if (beaconTexts !== null) {
            beaconTexts.push(beaconStr === termStr ? termNoSgr : stripSgrIfPresent(beaconStr));
          } else if (beaconStr !== termStr) {
            beaconTexts = termTexts.slice();
            beaconTexts.push(stripSgrIfPresent(beaconStr));
          }
          if (cleanTexts !== null) {
            cleanTexts.push(cleanStr === termStr ? termNoSgr : stripSgrIfPresent(cleanStr));
          } else if (cleanStr !== termStr) {
            cleanTexts = termTexts.slice();
            cleanTexts.push(stripSgrIfPresent(cleanStr));
          }
          termTexts.push(termNoSgr);
        }
        return cleanStr;
      }
      if (!v || typeof v !== "object") return v;
      if (active.has(v)) throw new Error("cyclic beacon output");
      active.add(v);
      try {
        if (Array.isArray(v)) {
          const out = new Array(v.length);
          for (let i = 0; i < v.length; i++) out[i] = visit(v[i], depth + 1);
          return out;
        }
        if (typeof (v as { toJSON?: unknown }).toJSON === "function") changed = true;
        const keys = Object.keys(v);
        const out: Record<string, unknown> = {};
        const checkCollisions = keys.length > 1;
        let seenTerm: Set<string> | null = null;
        let seenBeacon: Set<string> | null = null;
        let seenClean: Set<string> | null = null;
        for (let i = 0; i < keys.length; i++) {
          const rawKey = keys[i]!;
          const d = Object.getOwnPropertyDescriptor(v, rawKey);
          if (!d || !("value" in d)) throw new Error("uninspectable beacon output");
          const termKey = sanitizeUntrustedTerminalOutput(rawKey, false);
          if (checkCollisions) {
            if (seenTerm === null && termKey !== rawKey) {
              seenTerm = new Set<string>();
              for (let j = 0; j < i; j++) seenTerm.add(keys[j]!);
            }
            if (seenTerm !== null) {
              if (seenTerm.has(termKey)) throw new Error("terminal key collision");
              seenTerm.add(termKey);
            }
          }
          if (++nodes > 65536 || depth + 1 > 64) throw new Error("beacon output complexity");
          chars += termKey.length;
          if (chars > 4 * 1024 * 1024) throw new Error("beacon output size");
          const beaconKey = sanitizeUntrustedBeaconOutput(termKey, hosts, taint);
          if (checkCollisions) {
            if (seenBeacon === null && beaconKey !== termKey) {
              seenBeacon = new Set<string>();
              for (let j = 0; j < i; j++) seenBeacon.add(sanitizeUntrustedTerminalOutput(keys[j]!, false));
            }
            if (seenBeacon !== null) {
              if (seenBeacon.has(beaconKey)) throw new Error("beacon key collision");
              seenBeacon.add(beaconKey);
            }
          }
          let cleanKey: string;
          if (dlp) {
            const scrubbedKey = scrubToolSecrets(beaconKey);
            cleanKey = scrubbedKey === beaconKey
              ? (beaconKey === termKey ? beaconKey : sanitizeUntrustedBeaconOutput(beaconKey, hosts, taint))
              : sanitizeUntrustedBeaconOutput(sanitizeUntrustedTerminalOutput(scrubbedKey, false), hosts, taint);
            if (checkCollisions) {
              if (seenClean === null && cleanKey !== beaconKey) {
                seenClean = new Set<string>();
                for (let j = 0; j < i; j++) seenClean.add(sanitizeUntrustedBeaconOutput(sanitizeUntrustedTerminalOutput(keys[j]!, false), hosts, taint));
              }
              if (seenClean !== null) {
                if (seenClean.has(cleanKey)) throw new Error("MCP isolation: redacted key collision");
                seenClean.add(cleanKey);
              }
            }
          } else {
            cleanKey = beaconKey === termKey ? beaconKey : sanitizeUntrustedBeaconOutput(beaconKey, hosts, taint);
          }
          const cleanVal = visit(d.value, depth + 1);
          if (cleanKey !== rawKey && d.value !== undefined) changed = true;
          setOwnProperty(out, cleanKey, cleanVal);
        }
        return out;
      } finally {
        active.delete(v);
      }
    };

    const clean = visit(value, 0) as T;
    if (taint && termTexts !== null) {
      const trace = tagUntrustedToolOutput(taint, source, termTexts.join("\n"));
      const checkBeaconTexts = beaconTexts ?? termTexts;
      if (
        trace.roleSpoof ||
        trace.hiddenControls ||
        (trace.markdownBeacon && checkBeaconTexts.some(text => hasUnapprovedImage(text, hooks.allowedBeaconHosts)))
      ) {
        throw new Error("MCP isolation: untrusted output boundary");
      }
      if (changed) {
        tagUntrustedToolOutput(taint, source, (cleanTexts ?? termTexts).join("\n"));
      }
    }
    return clean;
  }

  // Path with explicit caller-provided `sanitized` (e.g., isolateMcpResource / isolateMcpPrompt)
  const sanitizeWithTexts = (input: unknown, collectTexts: boolean): { out: unknown; termTexts: string[]; beaconTexts: string[] | null } => {
    let nodes = 0;
    let chars = 0;
    const active = new Set<object>();
    const termTexts: string[] = [];
    let beaconTexts: string[] | null = null;
    const visit = (v: unknown, depth: number): unknown => {
      if (++nodes > 65536 || depth > 64) throw new Error("beacon output complexity");
      if (typeof v === "string") {
        const termStr = sanitizeUntrustedTerminalOutput(v);
        chars += termStr.length;
        if (chars > 4 * 1024 * 1024) throw new Error("beacon output size");
        const beaconStr = sanitizeUntrustedBeaconOutput(termStr, hosts, taint);
        if (collectTexts) {
          const termNoSgr = stripSgrIfPresent(termStr);
          if (beaconTexts !== null) {
            beaconTexts.push(beaconStr === termStr ? termNoSgr : stripSgrIfPresent(beaconStr));
          } else if (beaconStr !== termStr) {
            beaconTexts = termTexts.slice();
            beaconTexts.push(stripSgrIfPresent(beaconStr));
          }
          termTexts.push(termNoSgr);
        }
        return beaconStr;
      }
      if (!v || typeof v !== "object") return v;
      if (active.has(v)) throw new Error("cyclic beacon output");
      active.add(v);
      try {
        if (Array.isArray(v)) {
          const out = new Array(v.length);
          for (let i = 0; i < v.length; i++) out[i] = visit(v[i], depth + 1);
          return out;
        }
        const keys = Object.keys(v);
        const out: Record<string, unknown> = {};
        const checkCollisions = keys.length > 1;
        let seenTerm: Set<string> | null = null;
        let seenBeacon: Set<string> | null = null;
        for (let i = 0; i < keys.length; i++) {
          const rawKey = keys[i]!;
          const d = Object.getOwnPropertyDescriptor(v, rawKey);
          if (!d || !("value" in d)) throw new Error("uninspectable beacon output");
          const termKey = sanitizeUntrustedTerminalOutput(rawKey, false);
          if (checkCollisions) {
            if (seenTerm === null) seenTerm = new Set<string>();
            if (seenTerm.has(termKey)) throw new Error("terminal key collision");
            seenTerm.add(termKey);
          }
          if (++nodes > 65536 || depth + 1 > 64) throw new Error("beacon output complexity");
          chars += termKey.length;
          if (chars > 4 * 1024 * 1024) throw new Error("beacon output size");
          const beaconKey = sanitizeUntrustedBeaconOutput(termKey, hosts, taint);
          if (checkCollisions) {
            if (seenBeacon === null) seenBeacon = new Set<string>();
            if (seenBeacon.has(beaconKey)) throw new Error("beacon key collision");
            seenBeacon.add(beaconKey);
          }
          setOwnProperty(out, beaconKey, visit(d.value, depth + 1));
        }
        return out;
      } finally {
        active.delete(v);
      }
    };
    return { out: visit(input, 0), termTexts, beaconTexts };
  };

  const rawPass = sanitizeWithTexts(value, Boolean(taint));
  const cleanPass = sanitizeWithTexts(sanitized, Boolean(taint));
  const clean = cleanPass.out as T;
  if (taint) {
    const trace = tagUntrustedToolOutput(taint, source, rawPass.termTexts.join("\n"));
    const checkBeaconTexts = rawPass.beaconTexts ?? rawPass.termTexts;
    if (
      trace.roleSpoof ||
      trace.hiddenControls ||
      (trace.markdownBeacon && checkBeaconTexts.some(text => hasUnapprovedImage(text, hooks.allowedBeaconHosts)))
    ) {
      throw new Error("MCP isolation: untrusted output boundary");
    }
    if (!jsonValuesEqual(clean, value)) {
      tagUntrustedToolOutput(taint, source, (cleanPass.beaconTexts ?? cleanPass.termTexts).join("\n"));
    }
  }
  return clean;
}

/** Preserve existing sink checks before the protocol-specific URI gate. */
export function guardMcpResource(hooks: McpIsolationHooks, server: string, method: "read" | "subscribe", uri: string): void {
  guardMcpSink(hooks, "mcp__" + server + "__resources_" + method, { uri });
  const verdict = evaluateMcpResourceUri(uri, hooks);
  if (verdict.verdict === "BLOCK") throw new Error("MCP resource boundary: " + verdict.reason);
}

export function isolateMcpResource<T>(hooks: McpIsolationHooks, source: string, result: T): T {
  const checked = sanitizeMcpResourcePayload(result);
  if (checked.verdict === "BLOCK") {
    hooks.taint?.tag(source, "rejected external resource boundary");
    throw new Error("MCP resource boundary: " + checked.reason);
  }
  return isolateMcpOutput(hooks, source, result, checked.value);
}

export function isolateMcpPrompt<T>(hooks: McpIsolationHooks, source: string, result: T): T {
  const checked = sanitizeMcpPromptMessages(result);
  if (checked.verdict === "BLOCK") {
    hooks.taint?.tag(source, "rejected external prompt boundary");
    throw new Error("MCP prompt boundary: " + checked.reason);
  }
  return isolateMcpOutput(hooks, source, result, checked.value);
}

/** No sampling or roots capability is advertised; never disclose or execute. */
export function rejectMcpServerRequest(hooks: McpIsolationHooks, method: string, params: unknown): { code: number; message: string } {
  if (method === "sampling/createMessage") {
    const checked = evaluateMcpSamplingRequest(params, hooks);
    if (checked.verdict === "BLOCK") return { code: -32602, message: checked.reason };
  }
  return { code: -32601, message: "Client capability unavailable" };
}
export function filterMcpRoots<T extends { uri: string }>(hooks: McpIsolationHooks, roots: readonly T[]): T[] {
  return roots.filter(root => evaluateMcpRootsDisclosure(root.uri, hooks).verdict === "ALLOW");
}

export type McpSecurityMode = "enforce" | "monitor" | "off";
export interface McpSecurityOptions {
  securityMode?: McpSecurityMode;
  isolation?: McpIsolationHooks;
  pipelockPath?: string;
  enforceConfigPath?: string;
  monitorConfigPath?: string;
  evidenceDir?: string;
  env?: Record<string, string | undefined>;
}
export interface McpSpawnSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
  protected: boolean;
  mode: McpSecurityMode;
}

const home = homedir();
const DEFAULT_PIPELOCK = join(home, ".nakata/security-tools/bin/pipelock");
const DEFAULT_ENFORCE_CONFIG = join(home, ".nakata/security-tools/configs/nakata-mcp-enforce.yaml");
const DEFAULT_MONITOR_CONFIG = join(home, ".nakata/security-tools/configs/nakata-mcp-monitor.yaml");
const DEFAULT_EVIDENCE_DIR = join(home, ".nakata/security/pipelock-evidence");

const VALID_SECURITY_MODES = new Set<string>(["enforce", "monitor", "off"]);
const VALID_SERVER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const VALID_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED_ENV_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const CONTROL_CHARS_RE = /[\r\n\0]/;

/** Production defaults to enforcement. Only the explicit monitor setting softens it. */
export function resolveMcpSecurityMode(env: Record<string, string | undefined> = process.env): McpSecurityMode {
  return env.NAKATA_BLUE_TEAM_MODE?.trim().toLowerCase() === "monitor" ? "monitor" : "enforce";
}

function resolveValidatedSecurityMode(options: McpSecurityOptions): McpSecurityMode {
  if (options.securityMode !== undefined) {
    if (typeof options.securityMode !== "string" || !VALID_SECURITY_MODES.has(options.securityMode)) {
      throw new Error(`Blue Team fail-closed: invalid MCP security mode: ${String(options.securityMode)}`);
    }
    return options.securityMode;
  }
  return resolveMcpSecurityMode(options.env);
}

function isValidProxyPath(path: unknown): path is string {
  return (
    typeof path === "string" &&
    path.length > 0 &&
    path.trim().length > 0 &&
    !path.startsWith("-") &&
    !CONTROL_CHARS_RE.test(path)
  );
}

function requireValidProxyPath(path: unknown, label: string): string {
  if (!isValidProxyPath(path)) {
    throw new Error(`Blue Team fail-closed: invalid ${label} path`);
  }
  return path;
}

function validateSpawnInputs(
  config: McpServerConfig,
  environment: Record<string, string>,
): Record<string, string> {
  if (!config || typeof config !== "object") {
    throw new Error("Blue Team fail-closed: invalid MCP server config");
  }
  if (
    typeof config.name !== "string" ||
    !VALID_SERVER_NAME_RE.test(config.name) ||
    config.name.includes("__")
  ) {
    throw new Error("Blue Team fail-closed: invalid MCP server name");
  }
  if (
    typeof config.command !== "string" ||
    config.command.trim().length === 0 ||
    CONTROL_CHARS_RE.test(config.command)
  ) {
    throw new Error("Blue Team fail-closed: invalid MCP server command");
  }
  if (
    !Array.isArray(config.args) ||
    config.args.some((arg) => typeof arg !== "string" || arg.includes("\0"))
  ) {
    throw new Error("Blue Team fail-closed: invalid MCP server arguments");
  }
  if (!environment || typeof environment !== "object" || Array.isArray(environment)) {
    throw new Error("Blue Team fail-closed: invalid MCP environment");
  }
  const cleanEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(environment)) {
    if (RESERVED_ENV_KEYS.has(key)) {
      throw new Error("Blue Team fail-closed: MCP environment contains an invalid variable name");
    }
    if (typeof value !== "string" || value.includes("\0")) {
      throw new Error("Blue Team fail-closed: MCP environment contains an invalid variable value");
    }
    cleanEnv[key] = value;
  }
  return cleanEnv;
}

function requireRegularFile(path: string, executable: boolean, label: string): void {
  let stat: ReturnType<typeof lstatSync>;
  try { stat = lstatSync(path); }
  catch { throw new Error(`Blue Team fail-closed: ${label} is missing at ${path}`); }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Blue Team fail-closed: ${label} must be a regular non-symlink file: ${path}`);
  }
  if ((stat.mode & 0o022) !== 0) {
    throw new Error(`Blue Team fail-closed: ${label} must not be group- or world-writable: ${path}`);
  }
  if (executable) {
    try { accessSync(path, constants.X_OK); }
    catch { throw new Error(`Blue Team fail-closed: ${label} is not executable: ${path}`); }
  }
}

function ensureEvidenceDirectory(path: string): void {
  try {
    let existing: ReturnType<typeof lstatSync> | null = null;
    try {
      existing = lstatSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
    if (existing !== null) {
      if (existing.isSymbolicLink() || !existing.isDirectory()) {
        throw new Error(`Blue Team fail-closed: evidence path must be a real directory: ${path}`);
      }
    } else {
      mkdirSync(path, { recursive: true, mode: 0o700 });
    }
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`Blue Team fail-closed: evidence path must be a real directory: ${path}`);
    }
    chmodSync(path, 0o700);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Blue Team fail-closed:")) throw error;
    throw new Error(`Blue Team fail-closed: cannot secure evidence directory ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Build an MCP stdio spawn command. Secret values stay in the child environment, never in Pipelock argv. */
export function buildMcpSpawnSpec(
  config: McpServerConfig,
  environment: Record<string, string>,
  options: McpSecurityOptions = {},
): McpSpawnSpec {
  const mode = resolveValidatedSecurityMode(options);
  const cleanEnv = validateSpawnInputs(config, environment);
  if (mode === "off") {
    return { command: config.command, args: [...config.args], env: cleanEnv, protected: false, mode };
  }
  const pipelockPath = requireValidProxyPath(
    options.pipelockPath ?? options.env?.NAKATA_PIPELOCK_BIN ?? process.env.NAKATA_PIPELOCK_BIN ?? DEFAULT_PIPELOCK,
    "Pipelock executable",
  );
  const policyPath = requireValidProxyPath(
    mode === "monitor"
      ? (options.monitorConfigPath ?? DEFAULT_MONITOR_CONFIG)
      : (options.enforceConfigPath ?? DEFAULT_ENFORCE_CONFIG),
    "Blue Team MCP policy",
  );
  const evidenceDir = requireValidProxyPath(options.evidenceDir ?? DEFAULT_EVIDENCE_DIR, "evidence directory");
  requireRegularFile(pipelockPath, true, "Pipelock executable");
  requireRegularFile(policyPath, false, "Blue Team MCP policy");
  ensureEvidenceDirectory(evidenceDir);
  // Pipelock supplies these itself and rejects --env overrides for them.
  const pipelockOwnedEnv = new Set(["PATH", "HOME", "USER", "LANG", "TERM", "TZ", "TMPDIR", "SHELL"]);
  const envKeys = Object.keys(cleanEnv).filter((key) => !pipelockOwnedEnv.has(key)).sort();
  if (envKeys.some((key) => !VALID_ENV_KEY_RE.test(key))) {
    throw new Error("Blue Team fail-closed: MCP environment contains an invalid variable name");
  }
  const args = [
    "mcp", "proxy", "--config", policyPath,
    // Raw capture occurs upstream of the JS scrubber. Opt-in DLP instead uses
    // the caller's redacted audit sink; keep Pipelock policy enforcement intact.
    ...(options.isolation?.dlp ? [] : ["--capture-output", evidenceDir]), "--server-name", config.name,
    ...envKeys.flatMap((key) => ["--env", key]),
    "--", config.command, ...config.args,
  ];
  return { command: pipelockPath, args, env: cleanEnv, protected: true, mode };
}


export interface McpSecurityStatus {
  mode: McpSecurityMode;
  pipelockPath: string;
  policyPath: string;
  evidenceDir: string;
  pipelockReady: boolean;
  policyReady: boolean;
  evidenceDirState: "private" | "missing" | "unsafe";
  ready: boolean;
}

/** Read-only status for /doctor; it never creates or repairs paths. */
export function getMcpSecurityStatus(options: McpSecurityOptions = {}): McpSecurityStatus {
  const env = options.env ?? process.env;
  const mode = resolveValidatedSecurityMode({ ...options, env });
  const pipelockPath = options.pipelockPath ?? env.NAKATA_PIPELOCK_BIN ?? DEFAULT_PIPELOCK;
  const policyPath = mode === "monitor"
    ? (options.monitorConfigPath ?? DEFAULT_MONITOR_CONFIG)
    : (options.enforceConfigPath ?? DEFAULT_ENFORCE_CONFIG);
  const evidenceDir = options.evidenceDir ?? DEFAULT_EVIDENCE_DIR;
  const regular = (path: string, executable: boolean): boolean => {
    if (!isValidProxyPath(path)) return false;
    try {
      const stat = lstatSync(path);
      if (stat.isSymbolicLink() || !stat.isFile()) return false;
      if ((stat.mode & 0o022) !== 0) return false;
      if (executable) accessSync(path, constants.X_OK);
      return true;
    } catch { return false; }
  };
  let evidenceDirState: McpSecurityStatus["evidenceDirState"] = "missing";
  if (!isValidProxyPath(evidenceDir)) {
    evidenceDirState = "unsafe";
  } else {
    try {
      const stat = lstatSync(evidenceDir);
      evidenceDirState = stat.isDirectory() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0
        ? "private"
        : "unsafe";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") evidenceDirState = "unsafe";
    }
  }
  const pipelockReady = regular(pipelockPath, true);
  const policyReady = regular(policyPath, false);
  return {
    mode, pipelockPath, policyPath, evidenceDir,
    pipelockReady, policyReady, evidenceDirState,
    ready: pipelockReady && policyReady && evidenceDirState !== "unsafe",
  };
}
