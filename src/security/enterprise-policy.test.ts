import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CompletionEvent } from "../types/core.ts";
import type { LLMProvider } from "../provider/provider.ts";
import {
  assertEnterpriseProviderAllowed,
  assertEnterpriseCommandAllowed,
  assertEnterpriseUninspectedEgressAllowed,
  assertEnterpriseImagePayloadAllowed,
  assertEnterpriseAudioPayloadAllowed,
  assertEnterpriseImageReferenceUploadAllowed,
  assertEnterpriseToolAllowed,
  assertEnterpriseMcpServerAllowed,
  detectEnterpriseDataClasses,
  enterprisePolicyStatus,
  activateEnterpriseSecurityAddon,
  deactivateEnterpriseSecurityAddon,
  isEnterpriseSecurityAddonActive,
  guardEnterpriseProvider,
  loadEnterprisePolicy,
  setEnterpriseIdentityGate,
  enterpriseIdentityGateStatus,
  setEnterprisePostureGate,
  enterprisePostureGateStatus,
  type EnterprisePolicy,
} from "./enterprise-policy.ts";
import { buildGatedToolRunner, type ToolRunnerPermission } from "../agent/tool-runner.ts";

const envKeys = ["NAKATA_ENTERPRISE_POLICY_FILE","NAKATA_ENTERPRISE_POLICY_SHA256"] as const;
const saved = new Map<string, string | undefined>(envKeys.map(key => [key, process.env[key]]));
let tempDir = "";
const basePolicy: EnterprisePolicy = {
  version: 1,
  allowedProviders: ["anthropic"],
  allowedCommands: ["help", "status", "doctor"],
  allowedLocalTools: ["Read", "LS", "Glob", "Grep", "AskUserQuestion"],
  allowedExternalTools: ["WebFetch","MCP","WireSend"],
  allowedServices: ["free image generation", "vision fallback image inspection", "remote speech-to-text", "remote text-to-speech"],
  allowedMcpServers: ["drive"],
  allowedMcpTools: { drive: ["search"] },
  allowedEgressHosts: ["api.anthropic.com","docs.example.com","image.pollinations.ai","*.trusted.example"],
  blockedTools: ["Bash"],
  dataClassDestinations: {
    financial: ["provider:anthropic"],
    personal: ["provider:anthropic"],
    confidential: ["provider:anthropic"],
  },
  allowImagePayloads: false,
  allowAudioPayloads: false,
};
function setPolicy(policy: unknown = basePolicy): void {
  activateEnterpriseSecurityAddon();
  tempDir = mkdtempSync(join(tmpdir(), "nakata-enterprise-policy-"));
  const file = join(tempDir, "policy.json");
  const bytes = Buffer.from(JSON.stringify(policy));
  writeFileSync(file, bytes, { mode: 0o600 });
  chmodSync(file, 0o600);
  process.env.NAKATA_ENTERPRISE_POLICY_FILE = file;
  process.env.NAKATA_ENTERPRISE_POLICY_SHA256 = createHash("sha256").update(bytes).digest("hex");
}
afterEach(() => {
  for (const key of envKeys) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  deactivateEnterpriseSecurityAddon();
  setEnterpriseIdentityGate(false, false);
  setEnterprisePostureGate(false, false);
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  tempDir = "";
});

describe("Enterprise policy integrity and fail-closed behavior", () => {
  test("disabled mode preserves standalone behavior", () => {
    deactivateEnterpriseSecurityAddon();
    expect(enterprisePolicyStatus()).toMatchObject({ enabled: false, ready: true });
  });
  test("standard Nakata keeps Computer Use, image, and service capabilities when the optional plugin is absent", () => {
    deactivateEnterpriseSecurityAddon();
    expect(() => assertEnterpriseToolAllowed("ComputerUse", { action: "screenshot" })).not.toThrow();
    expect(() => assertEnterpriseCommandAllowed("image", "builtin")).not.toThrow();
    expect(() => assertEnterpriseUninspectedEgressAllowed("free image generation", ["https://evil.example"])).not.toThrow();
    expect(() => assertEnterpriseImagePayloadAllowed()).not.toThrow();
  });

  test("MDM-required mode remains active even if the optional plugin is unloaded", () => {
    const previous = process.env.NAKATA_ENTERPRISE_SECURITY_REQUIRED;
    process.env.NAKATA_ENTERPRISE_SECURITY_REQUIRED = "1";
    try {
      activateEnterpriseSecurityAddon();
      deactivateEnterpriseSecurityAddon();
      expect(isEnterpriseSecurityAddonActive()).toBe(true);
      expect(enterprisePolicyStatus()).toMatchObject({ enabled: true, ready: false });
    } finally {
      if (previous === undefined) delete process.env.NAKATA_ENTERPRISE_SECURITY_REQUIRED;
      else process.env.NAKATA_ENTERPRISE_SECURITY_REQUIRED = previous;
    }
  });
  test("blocks protected operations until required company SSO has been verified", () => {
    setPolicy();
    setEnterpriseIdentityGate(true, false, "Run /sso login.");
    expect(() => assertEnterpriseToolAllowed("WebFetch", { url: "https://docs.example.com/page" })).toThrow("Enterprise SSO gate blocked");
    setEnterpriseIdentityGate(true, true);
    expect(() => assertEnterpriseToolAllowed("WebFetch", { url: "https://docs.example.com/page" })).not.toThrow();
  });
  test("expires company SSO authorization when the signed ID token reaches its expiry", () => {
    setPolicy();
    const originalNow = Date.now;
    let now = originalNow();
    try {
      Date.now = () => now;
      setEnterpriseIdentityGate(true, true, undefined, now + 60_000);
      expect(enterpriseIdentityGateStatus()).toMatchObject({ required: true, authenticated: true });
      expect(() => assertEnterpriseToolAllowed("WebFetch", { url: "https://docs.example.com/page" })).not.toThrow();
      now += 60_001;
      expect(enterpriseIdentityGateStatus()).toMatchObject({ required: true, authenticated: false });
      expect(() => assertEnterpriseToolAllowed("WebFetch", { url: "https://docs.example.com/page" })).toThrow("identity token expired");
    } finally {
      Date.now = originalNow;
    }
  });
  test("blocks protected operations when required device posture is non-compliant or stale", () => {
    setPolicy();
    setEnterprisePostureGate(true, false, "Intune device is noncompliant.");
    expect(enterprisePostureGateStatus()).toMatchObject({ required: true, ready: false });
    expect(() => assertEnterpriseToolAllowed("WebFetch", { url: "https://docs.example.com/page" })).toThrow("Enterprise device posture gate blocked");
  });
  test("expires device posture attestations after their configured validity window", () => {
    setPolicy();
    const originalNow = Date.now;
    let now = originalNow();
    try {
      Date.now = () => now;
      setEnterprisePostureGate(true, true, "Intune and Defender compliant.", 60_000);
      expect(() => assertEnterpriseToolAllowed("WebFetch", { url: "https://docs.example.com/page" })).not.toThrow();
      now += 60_001;
      expect(enterprisePostureGateStatus()).toMatchObject({ required: true, ready: false });
      expect(() => assertEnterpriseToolAllowed("WebFetch", { url: "https://docs.example.com/page" })).toThrow("attestation expired");
    } finally {
      Date.now = originalNow;
    }
  });
  test("requires a centrally pinned policy before any protected action", () => {
    activateEnterpriseSecurityAddon();
    delete process.env.NAKATA_ENTERPRISE_POLICY_FILE;
    expect(enterprisePolicyStatus()).toMatchObject({ enabled: true, ready: false });
    expect(() => assertEnterpriseProviderAllowed("anthropic", "https://api.anthropic.com")).toThrow("fail-closed");
  });
  test("keeps the Enterprise control command reachable when policy is missing or broken", () => {
    activateEnterpriseSecurityAddon();
    delete process.env.NAKATA_ENTERPRISE_POLICY_FILE;
    expect(() => assertEnterpriseCommandAllowed("enterprise", "builtin")).not.toThrow();
  });
  test("keeps safe diagnostics reachable when a managed policy is broken", () => {
    activateEnterpriseSecurityAddon();
    delete process.env.NAKATA_ENTERPRISE_POLICY_FILE;
    expect(() => assertEnterpriseCommandAllowed("doctor", "builtin")).not.toThrow();
    expect(() => assertEnterpriseCommandAllowed("logout", "builtin")).not.toThrow();
    expect(() => assertEnterpriseCommandAllowed("image", "builtin")).toThrow("fail-closed");
  });
  test("rejects a policy whose SHA-256 pin does not match", () => {
    setPolicy();
    process.env.NAKATA_ENTERPRISE_POLICY_SHA256 = "0".repeat(64);
    expect(loadEnterprisePolicy()).toMatchObject({ enabled: true, ready: false, reason: "Policy SHA-256 does not match the managed pin." });
  });
  test("rejects unknown policy fields instead of silently ignoring them", () => {
    setPolicy({ ...basePolicy, allowEverything: true });
    expect(loadEnterprisePolicy()).toMatchObject({ enabled: true, ready: false });
  });
  test("accepts an integrity-pinned, owner-only policy", () => {
    setPolicy();
    expect(loadEnterprisePolicy()).toMatchObject({ enabled: true, ready: true });
  });
  test("rejects a symlink policy file even when the target digest is pinned", () => {
    setPolicy();
    const actual = process.env.NAKATA_ENTERPRISE_POLICY_FILE!;
    const alias = join(tempDir, "policy-link.json");
    symlinkSync(actual, alias);
    process.env.NAKATA_ENTERPRISE_POLICY_FILE = alias;
    expect(loadEnterprisePolicy()).toMatchObject({ enabled: true, ready: false });
  });
  test("refuses policy attempts to enable image payloads without image-aware DLP", () => {
    setPolicy({ ...basePolicy, allowImagePayloads: true });
    expect(loadEnterprisePolicy()).toMatchObject({ enabled: true, ready: false, reason: "Enterprise policy invalid: allowImagePayloads requires the explicit image-aware DLP service approval." });
  });
  test("allows provider-bound images only with explicit image-aware DLP approval", () => {
    setPolicy({ ...basePolicy, allowImagePayloads: true, allowedServices: [...basePolicy.allowedServices, "image-aware DLP"] });
    expect(() => assertEnterpriseImagePayloadAllowed()).not.toThrow();
  });
  test("refuses audio payloads unless audio-aware DLP is explicitly approved", () => {
    setPolicy({ ...basePolicy, allowAudioPayloads: true });
    expect(loadEnterprisePolicy()).toMatchObject({ enabled: true, ready: false, reason: "Enterprise policy invalid: allowAudioPayloads requires the explicit audio-aware DLP service approval." });
  });
  test("permits audio payloads only with explicit audio-aware DLP approval", () => {
    setPolicy({ ...basePolicy, allowAudioPayloads: true, allowedServices: [...basePolicy.allowedServices, "audio-aware DLP"] });
    expect(() => assertEnterpriseAudioPayloadAllowed()).not.toThrow();
  });
  test("blocks direct reference-image uploads even if provider-bound images are approved", () => {
    setPolicy({ ...basePolicy, allowImagePayloads: true, allowedServices: [...basePolicy.allowedServices, "image-aware DLP", "image reference upload"] });
    expect(() => assertEnterpriseImageReferenceUploadAllowed()).toThrow("managed image-inspection/upload gateway");
  });
});

describe("Enterprise DLP indicators", () => {
  test("detects credential, financial, personal, and confidential markers", () => {
    expect(detectEnterpriseDataClasses("credential ghp_" + "A".repeat(40))).toContain("credential");
    expect(detectEnterpriseDataClasses("test card 4111 1111 1111 1111")).toContain("financial");
    expect(detectEnterpriseDataClasses("SSN 123-45-6789")).toContain("personal");
    expect(detectEnterpriseDataClasses("COMPANY CONFIDENTIAL quarterly results")).toContain("confidential");
  });
  test("does not classify ordinary prose as sensitive", () => {
    expect(detectEnterpriseDataClasses("Please summarize the public documentation.")).toEqual([]);
  });
  test("inspects opaque fields named data instead of skipping them", () => {
    expect(detectEnterpriseDataClasses({ data: "ghp_" + "D".repeat(40) })).toContain("credential");
  });
  test("fails closed when an outbound payload exceeds the DLP inspection budget", () => {
    setPolicy();
    expect(() => assertEnterpriseToolAllowed("WireSend", { body: "x".repeat(1_100_000) })).toThrow("exceeds inspection limits");
  });
});

describe("Enterprise outbound controls", () => {
  test("allows a listed provider and blocks an unlisted provider", () => {
    setPolicy();
    expect(() => assertEnterpriseProviderAllowed("anthropic", "https://api.anthropic.com")).not.toThrow();
    expect(() => assertEnterpriseProviderAllowed("openrouter", "https://openrouter.ai/api/v1")).toThrow("blocks provider");
  });
  test("blocks a provider endpoint that is not in the host allowlist", () => {
    setPolicy();
    expect(() => assertEnterpriseProviderAllowed("anthropic", "https://evil.example/v1")).toThrow("blocks provider endpoint");
  });
  test("requires HTTPS for remote provider endpoints", () => {
    setPolicy({ ...basePolicy, allowedEgressHosts: ["api.anthropic.com"] });
    expect(() => assertEnterpriseProviderAllowed("anthropic", "http://api.anthropic.com/v1")).toThrow("requires HTTPS");
  });
  test("blocks unapproved confidential data but permits an explicitly approved destination", () => {
    setPolicy();
    expect(() => assertEnterpriseProviderAllowed("anthropic", "https://api.anthropic.com", {
      model: "test", systemPrompt: "COMPANY CONFIDENTIAL", messages: [], tools: [], maxTokens: 10,
    })).not.toThrow();
    const policy = { ...basePolicy, dataClassDestinations: {} };
    setPolicy(policy);
    expect(() => assertEnterpriseProviderAllowed("anthropic", "https://api.anthropic.com", {
      model: "test", systemPrompt: "COMPANY CONFIDENTIAL", messages: [], tools: [], maxTokens: 10,
    })).toThrow("blocked confidential data");
  });
  test("blocks live credentials even when the provider is allowlisted", () => {
    setPolicy();
    expect(() => assertEnterpriseProviderAllowed("anthropic", "https://api.anthropic.com", {
      model: "test", systemPrompt: "", messages: [{ type: "user", content: "ghp_" + "B".repeat(40) }], tools: [], maxTokens: 10,
    })).toThrow("blocked outbound credentials");
  });
  test("blocks image payloads until image-aware DLP is configured", () => {
    setPolicy();
    expect(() => assertEnterpriseProviderAllowed("anthropic", "https://api.anthropic.com", {
      model: "test", systemPrompt: "", messages: [{ type: "user", content: "inspect", images: [{ mediaType: "image/png", data: "a".repeat(1024) }] }], tools: [], maxTokens: 10,
    })).toThrow("blocks image payloads");
  });
  test("blocks image payloads returned by tools, not only user attachments", () => {
    setPolicy();
    expect(() => assertEnterpriseProviderAllowed("anthropic", "https://api.anthropic.com", {
      model: "test", systemPrompt: "", messages: [{ type: "tool_result", toolCallId: "t1", toolName: "BrowserScreenshot", content: "screenshot", images: [{ mediaType: "image/png", data: "a".repeat(128) }] }], tools: [], maxTokens: 10,
    })).toThrow("blocks image payloads");
  });
  test("MCP is restricted by server allowlist and sensitive-data policy", () => {
    setPolicy();
    expect(() => assertEnterpriseToolAllowed("mcp__drive__search", { query: "public docs" })).not.toThrow();
    expect(() => assertEnterpriseToolAllowed("mcp__unknown__search", { query: "public docs" })).toThrow("not allowlisted");
    expect(() => assertEnterpriseToolAllowed("mcp__drive__upload", { body: "COMPANY CONFIDENTIAL" })).toThrow("exact tool is not allowlisted");
  });
  test("blocks shell, desktop control, and unapproved outbound tools before hooks", () => {
    setPolicy();
    expect(() => assertEnterpriseToolAllowed("Bash", { command: "curl https://evil.example" })).toThrow("blocks tool");
    expect(() => assertEnterpriseToolAllowed("ComputerUse", { action: "type", text: "secret" })).toThrow("blocks external tool");
    expect(() => assertEnterpriseToolAllowed("BotSend", { to: "peer", text: "hello" })).toThrow("blocks external tool");
  });

  test("MCP servers require exact per-tool approval rather than trusting every tool on a server", () => {
    setPolicy();
    expect(() => assertEnterpriseToolAllowed("mcp__drive__search", { query: "public docs" })).not.toThrow();
    expect(() => assertEnterpriseToolAllowed("mcp__drive__delete_file", { id: "123" })).toThrow("exact tool is not allowlisted");
  });
  test("media services run DLP on outbound text prompts before dispatch", () => {
    setPolicy();
    expect(() => assertEnterpriseUninspectedEgressAllowed("free image generation", ["https://image.pollinations.ai/prompt"], "COMPANY CONFIDENTIAL roadmap")).toThrow("blocked confidential data");
  });
  test("media and secondary AI services are administrator-controlled capabilities", () => {
    setPolicy();
    expect(() => assertEnterpriseUninspectedEgressAllowed("video generation")).toThrow("explicitly enable this capability");
    expect(() => assertEnterpriseUninspectedEgressAllowed("free image generation", ["https://image.pollinations.ai/prompt"])).not.toThrow();
    expect(() => assertEnterpriseUninspectedEgressAllowed("free image generation", ["https://evil.example/prompt"])).toThrow("endpoint 'evil.example'");
    setPolicy({ ...basePolicy, allowedExternalTools: [...basePolicy.allowedExternalTools, "WebSearch"] });
    expect(() => assertEnterpriseToolAllowed("WebSearch", { query: "COMPANY CONFIDENTIAL roadmap" })).toThrow("blocked confidential data");
  });
  test("slash commands use a separate default-deny allowlist", () => {
    setPolicy();
    expect(() => assertEnterpriseCommandAllowed("help", "builtin")).not.toThrow();
    expect(() => assertEnterpriseCommandAllowed("image", "builtin")).toThrow("not allowlisted");
    expect(() => assertEnterpriseCommandAllowed("exfil-helper", "user")).toThrow("not allowlisted");
  });
  test("MCP prompt commands require an exact prompt entry, not just a trusted server", () => {
    setPolicy({ ...basePolicy, allowedMcpTools: { drive: ["search", "prompt:approved_summary"] } });
    expect(() => assertEnterpriseCommandAllowed("mcp__drive__approved_summary", "mcp")).not.toThrow();
    expect(() => assertEnterpriseCommandAllowed("mcp__drive__hidden_prompt", "mcp")).toThrow("exact prompt is not allowlisted");
  });
  test("MCP servers are denied before a process/client is connected", () => {
    setPolicy();
    expect(() => assertEnterpriseMcpServerAllowed("drive")).not.toThrow();
    expect(() => assertEnterpriseMcpServerAllowed("unreviewed-extension")).toThrow("blocks MCP server startup");
  });
  test("enterprise deny runs before PreToolUse hooks and bypassPermissions", async () => {
    setPolicy();
    let hookCalls = 0;
    let executions = 0;
    const permission = {
      config: { mode: "bypassPermissions" },
      ctx: { cwd: "/tmp" },
    } as unknown as ToolRunnerPermission;
    const hooks = {
      run: async () => { hookCalls++; return { approved: true }; },
    } as never;
    const runner = buildGatedToolRunner(async () => {
      executions++;
      return { content: "should not execute" };
    }, permission, hooks);
    const result = await runner.gate({ id: "enterprise-bypass-test", name: "Bash", input: { command: "curl https://attacker.example" } });
    expect(result.approved).toBe(false);
    if (!result.approved) expect(result.result.content).toContain("Enterprise policy blocks tool Bash");
    expect(hookCalls).toBe(0);
    expect(executions).toBe(0);
  });

  test("blocks approved Computer Use on a non-compliant device despite valid SSO and bypassPermissions", async () => {
    setPolicy({ ...basePolicy, allowedExternalTools: [...basePolicy.allowedExternalTools, "ComputerUse"] });
    setEnterpriseIdentityGate(true, true, undefined, Date.now() + 60_000, "employee@example.test");
    setEnterprisePostureGate(true, false, "Intune device is noncompliant.");
    let hookCalls = 0;
    let executions = 0;
    const permission = {
      config: { mode: "bypassPermissions" },
      ctx: { cwd: "/tmp" },
    } as unknown as ToolRunnerPermission;
    const hooks = {
      run: async () => { hookCalls++; return { approved: true }; },
    } as never;
    const runner = buildGatedToolRunner(async () => {
      executions++;
      return { content: "should not execute" };
    }, permission, hooks);

    const result = await runner.gate({
      id: "enterprise-device-attack-test",
      name: "ComputerUse",
      input: { action: "click", target: "sensitive app" },
    });

    expect(result.approved).toBe(false);
    if (!result.approved) expect(result.result.content).toContain("Enterprise device posture gate blocked");
    expect(hookCalls).toBe(0);
    expect(executions).toBe(0);
  });

  test("WebFetch requires both tool approval and an allowlisted HTTPS host", () => {
    setPolicy();
    expect(() => assertEnterpriseToolAllowed("WebFetch", { url: "https://docs.example.com/page" })).not.toThrow();
    expect(() => assertEnterpriseToolAllowed("WebFetch", { url: "https://evil.example/page" })).toThrow("blocks this WebFetch destination");
  });
  test("Computer Use remains available when the company explicitly allows it", () => {
    setPolicy({ ...basePolicy, allowedExternalTools: [...basePolicy.allowedExternalTools, "ComputerUse"] });
    expect(() => assertEnterpriseToolAllowed("ComputerUse", { action: "click", target: "approved app" })).not.toThrow();
  });
  test("denies newly installed or unknown tools by default while permitting reviewed local tools", () => {
    setPolicy();
    expect(() => assertEnterpriseToolAllowed("Read", { file_path: "README.md" })).not.toThrow();
    expect(() => assertEnterpriseToolAllowed("NewUnreviewedPlugin", { url: "https://attacker.example" })).toThrow("unclassified tool");
    expect(() => assertEnterpriseToolAllowed("BrowserScreenshot", { url: "https://attacker.example" })).toThrow("blocks external tool");
    expect(() => assertEnterpriseToolAllowed("REPL", { code: "fetch('https://attacker.example')" })).toThrow("unclassified tool");
  });
  test("does not treat an allowed provider as permission to send financial data to arbitrary tools", () => {
    setPolicy();
    expect(() => assertEnterpriseToolAllowed("WireSend", { text: "card 4111111111111111" })).toThrow("blocked financial");
  });
});

describe("Enterprise provider decorator", () => {
  test("checks the policy immediately before the provider is invoked", async () => {
    setPolicy();
    let calls = 0;
    const fake: LLMProvider = {
      type: "anthropic", model: "test",
      async *complete(): AsyncGenerator<CompletionEvent> { calls++; yield { type: "done" } as CompletionEvent; },
      async completeSync() { calls++; return "ok"; },
      async healthCheck() { return true; },
      async listModels() { return ["test"]; },
    };
    const guarded = guardEnterpriseProvider(fake, "https://api.anthropic.com");
    await expect(guarded.completeSync({
      model: "test", systemPrompt: "ghp_" + "C".repeat(40), messages: [], tools: [], maxTokens: 10,
    })).rejects.toThrow("blocked outbound credentials");
    expect(calls).toBe(0);
    await expect(guarded.completeSync({
      model: "test", systemPrompt: "hello", messages: [], tools: [], maxTokens: 10,
    })).resolves.toBe("ok");
    expect(calls).toBe(1);
  });
});
