import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import type { CompletionRequest, ProviderType } from "../types/core.ts";
import type { LLMProvider } from "../provider/provider.ts";
import { redactSecrets } from "../agent/secret-guard.ts";

export type EnterpriseDataClass = "credential" | "financial" | "personal" | "confidential";
export interface EnterprisePolicy {
  version: 1;
  allowedProviders: string[];
  allowedCommands: string[];
  allowedLocalTools: string[];
  allowedExternalTools: string[];
  allowedServices: string[];
  allowedMcpServers: string[];
  allowedMcpTools: Record<string, string[]>;
  allowedEgressHosts: string[];
  blockedTools: string[];
  dataClassDestinations: Partial<Record<EnterpriseDataClass, string[]>>;
  allowImagePayloads: boolean;
  allowAudioPayloads: boolean;
}
export interface EnterprisePolicyStatus {
  enabled: boolean;
  ready: boolean;
  reason?: string;
  digest?: string;
  policy?: EnterprisePolicy;
}
export class EnterprisePolicyError extends Error {
  readonly code = "NAKATA_ENTERPRISE_POLICY_BLOCK";
  constructor(message: string) { super(message); this.name = "EnterprisePolicyError"; }
}

const MAX_POLICY_BYTES = 256 * 1024;
const PROVIDERS = new Set(["openai","deepseek","minimax","anthropic","glm","evren","experiential","refuseless","gemini","openrouter","moonshot","ollama","nvidia","cloudflare","oauth","zenith","xai","groq","tokenlab","custom"]);
const DATA_CLASSES: EnterpriseDataClass[] = ["credential","financial","personal","confidential"];
const EXTERNAL_TOOLS = new Set([
  "WebFetch","WebSearch","Fetch","ListMcpResources","ReadMcpResource",
  "BotSend","WireSend","SendMessage","ComputerUse","BrowserScreenshot","Weather","GenerateImage","PushNotification",
]);
const ENV = {
  file: "NAKATA_ENTERPRISE_POLICY_FILE",
  digest: "NAKATA_ENTERPRISE_POLICY_SHA256",
};

function fail(message: string): never { throw new EnterprisePolicyError(message); }
function stringArray(value: unknown, field: string, allowed?: Set<string>): string[] {
  if (!Array.isArray(value) || value.some(v => typeof v !== "string" || !v.trim())) {
    fail(`Enterprise policy invalid: ${field} must be an array of non-empty strings.`);
  }
  const out = [...new Set((value as string[]).map(v => v.trim()))];
  if (allowed && out.some(v => !allowed.has(v))) fail(`Enterprise policy invalid: unknown value in ${field}.`);
  return out;
}
function parsePolicy(raw: unknown): EnterprisePolicy {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("Enterprise policy invalid: expected a JSON object.");
  const value = raw as Record<string, unknown>;
  const permitted = new Set(["version","allowedProviders","allowedCommands","allowedLocalTools","allowedExternalTools","allowedServices","allowedMcpServers","allowedMcpTools","allowedEgressHosts","blockedTools","dataClassDestinations","allowImagePayloads","allowAudioPayloads"]);
  if (Object.keys(value).some(key => !permitted.has(key))) fail("Enterprise policy invalid: unknown field.");
  if (value.version !== 1) fail("Enterprise policy invalid: unsupported version.");
  const allowedProviders = stringArray(value.allowedProviders, "allowedProviders", PROVIDERS);
  const allowedCommands = stringArray(value.allowedCommands, "allowedCommands");
  const allowedLocalTools = stringArray(value.allowedLocalTools, "allowedLocalTools");
  const allowedExternalTools = stringArray(value.allowedExternalTools, "allowedExternalTools", new Set([...EXTERNAL_TOOLS, "MCP"]));
  const allowedServices = stringArray(value.allowedServices, "allowedServices");
  const allowedMcpServers = stringArray(value.allowedMcpServers, "allowedMcpServers");
  const allowedMcpToolsRaw = value.allowedMcpTools;
  if (!allowedMcpToolsRaw || typeof allowedMcpToolsRaw !== "object" || Array.isArray(allowedMcpToolsRaw)) {
    fail("Enterprise policy invalid: allowedMcpTools must map server names to exact tool-name arrays.");
  }
  const allowedMcpTools: Record<string, string[]> = {};
  for (const [server, tools] of Object.entries(allowedMcpToolsRaw as Record<string, unknown>)) {
    if (!allowedMcpServers.includes(server)) fail("Enterprise policy invalid: allowedMcpTools references a server outside allowedMcpServers.");
    allowedMcpTools[server] = stringArray(tools, `allowedMcpTools.${server}`);
  }
  const allowedEgressHosts = stringArray(value.allowedEgressHosts, "allowedEgressHosts");
  for (const host of allowedEgressHosts) {
    if (host.includes("://") || host.includes("/") || host.includes("@") || host.includes(":")) {
      fail("Enterprise policy invalid: allowedEgressHosts entries must be hostnames or *.domain patterns.");
    }
    if (!/^(?:\*\.)?[a-z0-9.-]+$/i.test(host)) fail("Enterprise policy invalid: invalid egress hostname.");
  }
  const blockedTools = stringArray(value.blockedTools, "blockedTools");
  if (typeof value.allowImagePayloads !== "boolean") fail("Enterprise policy invalid: allowImagePayloads must be boolean.");
  if (value.allowImagePayloads === true && !allowedServices.includes("image-aware DLP")) {
    fail("Enterprise policy invalid: allowImagePayloads requires the explicit image-aware DLP service approval.");
  }
  if (typeof value.allowAudioPayloads !== "boolean") fail("Enterprise policy invalid: allowAudioPayloads must be boolean.");
  if (value.allowAudioPayloads === true && !allowedServices.includes("audio-aware DLP")) {
    fail("Enterprise policy invalid: allowAudioPayloads requires the explicit audio-aware DLP service approval.");
  }
  const destinationsRaw = value.dataClassDestinations;
  if (!destinationsRaw || typeof destinationsRaw !== "object" || Array.isArray(destinationsRaw)) {
    fail("Enterprise policy invalid: dataClassDestinations must be an object.");
  }
  const destinations = destinationsRaw as Record<string, unknown>;
  if (Object.keys(destinations).some(key => !DATA_CLASSES.includes(key as EnterpriseDataClass))) {
    fail("Enterprise policy invalid: unknown data class.");
  }
  const dataClassDestinations: EnterprisePolicy["dataClassDestinations"] = {};
  for (const cls of DATA_CLASSES) {
    if (destinations[cls] !== undefined) dataClassDestinations[cls] = stringArray(destinations[cls], `dataClassDestinations.${cls}`);
  }
  return { version: 1, allowedProviders, allowedCommands, allowedLocalTools, allowedExternalTools, allowedServices, allowedMcpServers, allowedMcpTools, allowedEgressHosts, blockedTools, dataClassDestinations, allowImagePayloads: value.allowImagePayloads, allowAudioPayloads: value.allowAudioPayloads };
}

let enterpriseAddonActive = false;
let enterpriseIdentityRequired = false;
let enterpriseIdentityAuthenticated = false;
let enterpriseIdentityValidUntil = 0;
let enterpriseIdentityActor: string | undefined;
let enterpriseIdentityReason = "Enterprise identity has not been verified.";
let enterprisePostureRequired = false;
let enterprisePostureReady = false;
let enterprisePostureValidUntil = 0;
let enterprisePostureReason = "Enterprise device posture has not been checked.";

/** Updated by the optional enterprise integration connectors after live MDM/EDR validation. */
export function setEnterprisePostureGate(required: boolean, ready: boolean, reason?: string, validForMs = 600_000): void {
  enterprisePostureRequired = required;
  enterprisePostureReady = ready;
  enterprisePostureValidUntil = ready ? Date.now() + Math.max(60_000, validForMs) : 0;
  enterprisePostureReason = reason ?? (ready ? "Device posture verified." : "Required device posture validation failed.");
}
export function enterprisePostureGateStatus(): { required: boolean; ready: boolean; reason: string; validUntil?: string } {
  const fresh = enterprisePostureReady && Date.now() <= enterprisePostureValidUntil;
  return { required: enterprisePostureRequired, ready: fresh, reason: fresh ? enterprisePostureReason : enterprisePostureRequired ? "Device posture attestation is stale; refresh required." : enterprisePostureReason, ...(fresh ? { validUntil: new Date(enterprisePostureValidUntil).toISOString() } : {}) };
}
function assertEnterprisePostureGate(): void {
  if (isEnterpriseSecurityAddonActive() && enterprisePostureRequired && (!enterprisePostureReady || Date.now() > enterprisePostureValidUntil)) {
    fail("Enterprise device posture gate blocked this action: " + (Date.now() > enterprisePostureValidUntil ? "device posture attestation expired; live MDM/EDR check required." : enterprisePostureReason));
  }
}

/** Updated by the optional enterprise identity connector after cryptographic verification. */
export function setEnterpriseIdentityGate(required: boolean, authenticated: boolean, reason?: string, validUntilEpochMs?: number, actor?: string): void {
  enterpriseIdentityRequired = required;
  enterpriseIdentityAuthenticated = authenticated;
  enterpriseIdentityValidUntil = authenticated
    ? (validUntilEpochMs ?? Date.now() + 600_000)
    : 0;
  enterpriseIdentityActor = authenticated ? actor : undefined;
  enterpriseIdentityReason = reason ?? (authenticated ? "Verified." : "Enterprise SSO login is required.");
}
export function enterpriseIdentityGateStatus(): { required: boolean; authenticated: boolean; reason: string; validUntil?: string; actor?: string } {
  const fresh = enterpriseIdentityAuthenticated && Date.now() <= enterpriseIdentityValidUntil;
  return {
    required: enterpriseIdentityRequired,
    authenticated: fresh,
    reason: fresh ? enterpriseIdentityReason : enterpriseIdentityRequired
      ? (enterpriseIdentityAuthenticated ? "Company SSO identity token has expired; run /sso login." : enterpriseIdentityReason)
      : enterpriseIdentityReason,
    ...(fresh ? { validUntil: new Date(enterpriseIdentityValidUntil).toISOString() } : {}),
    ...(fresh && enterpriseIdentityActor ? { actor: enterpriseIdentityActor } : {}),
  };
}
function assertEnterpriseIdentityGate(): void {
  if (isEnterpriseSecurityAddonActive() && enterpriseIdentityRequired &&
      (!enterpriseIdentityAuthenticated || Date.now() > enterpriseIdentityValidUntil)) {
    const expired = enterpriseIdentityAuthenticated && Date.now() > enterpriseIdentityValidUntil;
    fail("Enterprise SSO gate blocked this action: " +
      (expired ? "company identity token expired; run /sso login." : enterpriseIdentityReason));
  }
}

/** Called only by the opt-in Nakata Enterprise Security plugin. */
export function activateEnterpriseSecurityAddon(): void { enterpriseAddonActive = true; }
/** Called by the plugin manager when the optional add-on is disabled/unloaded. */
export function deactivateEnterpriseSecurityAddon(): void { enterpriseAddonActive = false; }
export function isEnterpriseSecurityAddonActive(): boolean {
  return enterpriseAddonActive || process.env.NAKATA_ENTERPRISE_SECURITY_REQUIRED === "1";
}

/** Loads and verifies the centrally pinned policy on every decision; no stale in-memory cache. */
export function loadEnterprisePolicy(env: NodeJS.ProcessEnv = process.env): EnterprisePolicyStatus {
  const enabled = isEnterpriseSecurityAddonActive();
  if (!enabled) return { enabled: false, ready: true };
  const file = env[ENV.file]?.trim();
  const expected = env[ENV.digest]?.trim().toLowerCase();
  if (!file || !expected || !/^[a-f0-9]{64}$/.test(expected)) {
    return { enabled: true, ready: false, reason: "Managed policy path and SHA-256 pin are required." };
  }
  let fd: number | undefined;
  try {
    // O_NOFOLLOW + fstat on the opened descriptor avoids a symlink swap between
    // path validation and read. Never verify one inode and then read another.
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { enabled: true, ready: false, reason: "Policy must be a regular non-symlink file." };
    if (stat.size > MAX_POLICY_BYTES) return { enabled: true, ready: false, reason: "Policy exceeds the 256 KiB size limit." };
    if ((stat.mode & 0o022) !== 0) return { enabled: true, ready: false, reason: "Policy must not be group/world writable." };
    if (typeof process.getuid === "function" && stat.uid !== 0 && stat.uid !== process.getuid()) {
      return { enabled: true, ready: false, reason: "Policy owner must be root or the current service account." };
    }
    const raw = readFileSync(fd);
    const digest = createHash("sha256").update(raw).digest("hex");
    if (digest !== expected) return { enabled: true, ready: false, reason: "Policy SHA-256 does not match the managed pin." };
    const policy = parsePolicy(JSON.parse(raw.toString("utf8")) as unknown);
    return { enabled: true, ready: true, digest, policy };
  } catch (error) {
    return {
      enabled: true,
      ready: false,
      reason: error instanceof EnterprisePolicyError ? error.message :
        error instanceof SyntaxError ? "Policy file is not valid JSON." : "Policy file is missing, is a symlink, or is unreadable.",
    };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function verifiedPolicy(): EnterprisePolicy | null {
  const status = loadEnterprisePolicy();
  if (!status.enabled) return null;
  if (!status.ready || !status.policy) fail(`Enterprise mode fail-closed: ${status.reason ?? "policy unavailable"}`);
  assertEnterpriseIdentityGate();
  assertEnterprisePostureGate();
  return status.policy;
}

/** Require every enterprise integration endpoint to be covered by the managed egress allowlist. */
export function assertEnterpriseIntegrationEndpointAllowed(endpoint: string): void {
  const status = loadEnterprisePolicy();
  if (!status.enabled) return;
  if (!status.ready || !status.policy) fail("Enterprise integrations require a verified managed policy.");
  const host = endpointHost(endpoint);
  if (!hostAllowed(host, status.policy)) fail(`Enterprise policy blocks integration endpoint '${host}'.`);
}

function hostMatches(host: string, pattern: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  const p = pattern.toLowerCase().replace(/\.$/, "");
  return p.startsWith("*.") ? h.endsWith(p.slice(1)) && h !== p.slice(2) : h === p;
}
function hostAllowed(host: string, policy: EnterprisePolicy): boolean {
  return policy.allowedEgressHosts.some(pattern => hostMatches(host, pattern));
}

interface TextScanState {
  parts: string[];
  totalChars: number;
  exceeded: boolean;
}
function collectText(value: unknown, state: TextScanState, depth = 0): void {
  if (state.exceeded) return;
  if (depth > 12) { state.exceeded = true; return; }
  if (typeof value === "string") {
    if (value.length > 1_000_000 || state.totalChars + value.length > 2_000_000) {
      state.exceeded = true;
      return;
    }
    state.parts.push(value);
    state.totalChars += value.length;
  } else if (Array.isArray(value)) {
    for (const item of value) collectText(item, state, depth + 1);
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value as Record<string, unknown>)) {
      collectText(item, state, depth + 1);
    }
  }
}

function validLuhn(digits: string): boolean {
  let sum = 0, parity = digits.length % 2;
  for (let i = 0; i < digits.length; i++) {
    let n = Number(digits[i]);
    if (i % 2 === parity) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  return sum % 10 === 0;
}
function validIban(iban: string): boolean {
  const normalized = iban.replace(/\s+/g, "").toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(normalized)) return false;
  const rearranged = normalized.slice(4) + normalized.slice(0, 4);
  let remainder = 0;
  for (const char of rearranged) {
    const digits = /[A-Z]/.test(char) ? String(char.charCodeAt(0) - 55) : char;
    for (const digit of digits) remainder = (remainder * 10 + Number(digit)) % 97;
  }
  return remainder === 1;
}
function validTurkishId(id: string): boolean {
  if (!/^[1-9]\d{10}$/.test(id)) return false;
  const d = [...id].map(Number);
  const tenth = ((d[0]! + d[2]! + d[4]! + d[6]! + d[8]!) * 7 -
    (d[1]! + d[3]! + d[5]! + d[7]!)) % 10;
  return (tenth + 10) % 10 === d[9] && d.slice(0, 10).reduce((a,b) => a+b, 0) % 10 === d[10];
}

/** High-signal, deterministic DLP indicators; this is not semantic document classification. */
function scanEnterpriseData(value: unknown): { classes: EnterpriseDataClass[]; exceeded: boolean } {
  const state: TextScanState = { parts: [], totalChars: 0, exceeded: false };
  collectText(value, state);
  if (state.exceeded) return { classes: [], exceeded: true };
  const text = state.parts.join("\n");
  const classes = new Set<EnterpriseDataClass>();
  if (redactSecrets(text).redacted ||
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|(?:password|passwd|secret|api[_-]?key|access[_-]?token)\s*[:=]\s*[^\s]{8,}/i.test(text) ||
      /(?:postgres|mysql|mongodb|redis):\/\/[^\s:@]+:[^\s@]+@/i.test(text)) classes.add("credential");
  const cardCandidates = text.match(/(?:\d[ -]?){13,19}/g) ?? [];
  if (cardCandidates.some(candidate => {
    const digits = candidate.replace(/\D/g, "");
    return digits.length >= 13 && digits.length <= 19 && validLuhn(digits);
  }) || (text.match(/\b[A-Z]{2}\d{2}[A-Z0-9 ]{11,34}\b/gi) ?? []).some(validIban)) classes.add("financial");
  const ids = text.match(/\b[1-9]\d{10}\b/g) ?? [];
  if (/\b\d{3}-\d{2}-\d{4}\b/.test(text) || ids.some(validTurkishId)) classes.add("personal");
  if (/\b(?:TOP SECRET|STRICTLY CONFIDENTIAL|COMPANY CONFIDENTIAL|INTERNAL ONLY|CONFIDENTIAL|PROPRIETARY|RESTRICTED)\b/i.test(text)) classes.add("confidential");
  return { classes: DATA_CLASSES.filter(cls => classes.has(cls)), exceeded: false };
}

export function detectEnterpriseDataClasses(value: unknown): EnterpriseDataClass[] {
  return scanEnterpriseData(value).classes;
}

function assertDataAllowed(data: unknown, destination: string, policy: EnterprisePolicy): void {
  const scan = scanEnterpriseData(data);
  if (scan.exceeded) fail("Enterprise DLP blocked an outbound payload that exceeds inspection limits; route it through the managed content-inspection gateway.");
  const classes = scan.classes;
  if (classes.includes("credential")) fail("Enterprise DLP blocked outbound credentials. Use a managed secret reference, never paste a live credential into an AI request.");
  for (const cls of classes) {
    const destinations = policy.dataClassDestinations[cls] ?? [];
    if (!destinations.includes(destination)) {
      fail(`Enterprise DLP blocked ${cls} data from ${destination}. This destination is not approved for that data class.`);
    }
  }
}

function endpointHost(endpoint: string | undefined): string {
  if (!endpoint) fail("Enterprise mode requires an explicit provider endpoint.");
  let parsed: URL;
  try { parsed = new URL(endpoint); } catch { fail("Enterprise mode rejected an invalid provider endpoint."); }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) fail("Enterprise mode rejected provider endpoint credentials or query parameters.");
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === "localhost" || host === "127.0.0.1" || host === "::1";
  if (parsed.protocol !== "https:" && !(isLoopback && parsed.protocol === "http:")) {
    fail("Enterprise mode requires HTTPS for remote provider endpoints.");
  }
  return host;
}

export function assertEnterpriseProviderAllowed(
  provider: ProviderType,
  endpoint: string | undefined,
  request?: CompletionRequest,
): void {
  const policy = verifiedPolicy();
  if (!policy) return;
  if (!policy.allowedProviders.includes(provider)) fail(`Enterprise policy blocks provider '${provider}'.`);
  const host = endpointHost(endpoint);
  if (!hostAllowed(host, policy)) fail(`Enterprise policy blocks provider endpoint '${host}'.`);
  if (request) {
    if (!policy.allowImagePayloads && request.messages.some(message => (message.type === "user" || message.type === "tool_result") && (message.images?.length ?? 0) > 0)) {
      fail("Enterprise policy blocks image payloads until an image-aware DLP inspection service is configured.");
    }
    assertDataAllowed({ systemPrompt: request.systemPrompt, messages: request.messages }, `provider:${provider}`, policy);
  }
}

const SAFE_DIAGNOSTIC_COMMANDS = new Set(["doctor", "help", "status", "logout", "sso", "enterprise"]);

export function assertEnterpriseCommandAllowed(name: string, source: "builtin" | "user" | "mcp" = "builtin"): void {
  const status = loadEnterprisePolicy();
  if (!status.enabled) return;
  // Keep a recovery path if the managed policy is missing/corrupt; do not turn
  // a bad deployment into an unrecoverable locked CLI.
  if (!status.ready || !status.policy) {
    if (source === "builtin" && SAFE_DIAGNOSTIC_COMMANDS.has(name)) return;
    fail(`Enterprise mode fail-closed: ${status.reason ?? "policy unavailable"}`);
  }
  const policy = status.policy;
  if (SAFE_DIAGNOSTIC_COMMANDS.has(name)) return;
  assertEnterpriseIdentityGate();
  if (source === "mcp" && name.startsWith("mcp__")) {
    const prefix = "mcp__";
    const split = name.indexOf("__", prefix.length);
    const server = split > 0 ? name.slice(prefix.length, split) : "";
    const prompt = split > 0 ? name.slice(split + 2) : "";
    if (server && policy.allowedMcpServers.includes(server) &&
        (policy.allowedMcpTools[server] ?? []).includes(`prompt:${prompt}`)) return;
    fail(`Enterprise policy blocks MCP prompt '${name}'; the exact prompt is not allowlisted.`);
  }
  if (!policy.allowedCommands.includes(name)) {
    fail(`Enterprise policy blocks command '/${name}'; it is not allowlisted.`);
  }
}

export function assertEnterpriseMcpServerAllowed(server: string): void {
  const policy = verifiedPolicy();
  if (policy && !policy.allowedMcpServers.includes(server)) {
    fail(`Enterprise policy blocks MCP server startup: "${server}" is not allowlisted.`);
  }
}

function mcpServerFor(toolName: string, policy: EnterprisePolicy): string | null {
  if (!toolName.startsWith("mcp__")) return null;
  return policy.allowedMcpServers.find(server => toolName.startsWith(`mcp__${server}__`)) ?? null;
}
function toolDestination(toolName: string, input: Record<string, unknown>, policy: EnterprisePolicy): string | null {
  if (policy.blockedTools.includes(toolName)) fail("Enterprise policy blocks tool " + toolName + ".");
  if (toolName.startsWith("mcp__")) {
    const server = mcpServerFor(toolName, policy);
    if (!server) fail("Enterprise policy blocks this MCP server; the server is not allowlisted.");
    if (!policy.allowedExternalTools.includes("MCP")) fail("Enterprise policy blocks external MCP tools.");
    const remoteName = toolName.slice(`mcp__${server}__`.length);
    if (!remoteName || !(policy.allowedMcpTools[server] ?? []).includes(remoteName)) {
      fail(`Enterprise policy blocks MCP tool '${server}/${remoteName}'; the exact tool is not allowlisted.`);
    }
    return `mcp:${server}`;
  }
  if (toolName === "WebFetch" || toolName === "Fetch") {
    if (!policy.allowedExternalTools.includes(toolName)) fail("Enterprise policy blocks external fetch.");
    const rawUrl = input.url;
    if (typeof rawUrl !== "string") fail("Enterprise policy requires a valid WebFetch URL.");
    let url: URL;
    try { url = new URL(rawUrl); } catch { fail("Enterprise policy rejected an invalid WebFetch URL."); }
    if (url.protocol !== "https:" || url.username || url.password || !hostAllowed(url.hostname, policy)) {
      fail("Enterprise policy blocks this WebFetch destination.");
    }
    return `host:${url.hostname.toLowerCase()}`;
  }
  if (toolName === "ListMcpResources" || toolName === "ReadMcpResource") {
    if (!policy.allowedExternalTools.includes(toolName)) fail("Enterprise policy blocks MCP resource access.");
    const server = input.server;
    if (typeof server !== "string" || !policy.allowedMcpServers.includes(server)) fail("Enterprise policy blocks this MCP resource server.");
    return "mcp:" + server;
  }
  if (EXTERNAL_TOOLS.has(toolName)) {
    if (!policy.allowedExternalTools.includes(toolName)) fail(`Enterprise policy blocks external tool '${toolName}'.`);
    return `tool:${toolName}`;
  }
  if (policy.allowedExternalTools.includes(toolName)) return `tool:${toolName}`;
  if (policy.allowedLocalTools.includes(toolName)) return null;
  fail(`Enterprise policy blocks unclassified tool '${toolName}'; add it to an explicit reviewed allowlist.`);
}

/** Runs before hooks, permission modes, approvals, or tool execution. */
export function assertEnterpriseToolAllowed(toolName: string, input: Record<string, unknown>): void {
  const policy = verifiedPolicy();
  if (!policy) return;
  const destination = toolDestination(toolName, input, policy);
  if (destination) assertDataAllowed(input, destination, policy);
  else if (policy.blockedTools.includes(toolName)) fail(`Enterprise policy blocks tool '${toolName}'.`);
}

/** Non-bypassable provider decorator for every provider created by the factory. */
export function guardEnterpriseProvider<T extends LLMProvider>(provider: T, endpoint: string | undefined, policyProvider: ProviderType = provider.type): T {
  // Proxy keeps the concrete provider prototype/constructor intact for diagnostics
  // and existing wrapper unwrapping, while replacing every network-facing method.
  return new Proxy(provider, {
    get(target, property) {
      if (property === "complete") return async function* (request: CompletionRequest) {
        assertEnterpriseProviderAllowed(policyProvider, endpoint, request);
        yield* target.complete(request);
      };
      if (property === "completeSync") return async (request: CompletionRequest) => {
        assertEnterpriseProviderAllowed(policyProvider, endpoint, request);
        return target.completeSync(request);
      };
      if (property === "healthCheck") return async () => {
        assertEnterpriseProviderAllowed(policyProvider, endpoint);
        return target.healthCheck();
      };
      if (property === "listModels") return async () => {
        assertEnterpriseProviderAllowed(policyProvider, endpoint);
        return target.listModels();
      };
      return Reflect.get(target, property, target);
    },
  }) as T;
}

/** Blocks direct-to-vendor AI/media paths that do not yet pass through a
 * company content-inspection gateway. This is independent of tool permission. */
/** Raw image/file payloads need pixel-aware enterprise DLP, not text scanning. */
export function assertEnterpriseImagePayloadAllowed(): void {
  const policy = verifiedPolicy();
  if (policy && !policy.allowImagePayloads) {
    fail("Enterprise policy blocks raw image payloads until an image-aware DLP inspection gateway is integrated.");
  }
}
/** Direct app-to-vendor reference uploads bypass the provider DLP gateway. */
/** Raw audio files can include personal/business data and require media-aware DLP. */
export function assertEnterpriseAudioPayloadAllowed(): void {
  const policy = verifiedPolicy();
  if (policy && !policy.allowAudioPayloads) {
    fail("Enterprise policy blocks raw audio payloads until an audio-aware DLP inspection gateway is integrated.");
  }
}
export function assertEnterpriseImageReferenceUploadAllowed(): void {
  if (verifiedPolicy()) {
    fail("Enterprise policy blocks direct reference-image uploads; route them through a managed image-inspection/upload gateway first.");
  }
}

export function assertEnterpriseUninspectedEgressAllowed(service: string, endpoints: string[] = [], payload?: unknown): void {
  const policy = verifiedPolicy();
  if (!policy) return;
  if (!policy.allowedServices.includes(service)) {
    fail(`Enterprise policy blocks service '${service}'. A company administrator must explicitly enable this capability.`);
  }
  for (const endpoint of endpoints) {
    const host = endpointHost(endpoint);
    if (!hostAllowed(host, policy)) fail(`Enterprise policy blocks ${service} endpoint '${host}'.`);
  }
  if (payload !== undefined) assertDataAllowed(payload, `service:${service}`, policy);
}

export function enterprisePolicyStatus(): Omit<EnterprisePolicyStatus, "policy"> {
  const { policy: _policy, ...status } = loadEnterprisePolicy();
  return status;
}

export function enterprisePolicyEnvironmentNames(): string[] {
  return Object.values(ENV);
}

export function enterpriseMachineLabel(): string { return hostname(); }
