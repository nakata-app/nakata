import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { assertEnterpriseIntegrationEndpointAllowed } from "./enterprise-policy.ts";
import { checkEnterpriseScimProvisioningService } from "./enterprise-scim-service.ts";
import {
  acknowledgeEnterpriseSiemEvent,
  claimEnterpriseSiemEvent,
  enqueueEnterpriseSiemEvent,
  failEnterpriseSiemEvent,
  getEnterpriseSiemQueueEntry,
  getEnterpriseSiemQueueStatus,
  listDueEnterpriseSiemEventIds,
} from "./enterprise-siem-outbox.ts";

export interface EnterpriseIntegrationConfig {
  version: 1;
  identity?: {
    kind: "oidc"; required: boolean; issuer: string; clientId: string; redirectUri: string;
    allowedTenants?: string[]; allowedGroups?: string[]; allowedEmailDomains?: string[]; requiredAmr?: string[]; scopes?: string[];
  };
  microsoft?: { tenantId: string; clientId: string; clientSecretEnv: string };
  mdm?: { kind: "intune"; required: boolean; deviceIdEnv?: string; maxLastSyncAgeSeconds?: number };
  edr?: { kind: "defender"; required: boolean; maxLastSeenAgeSeconds?: number; allowedRiskScores?: string[] };
  scim?: { baseUrl: string; tokenEnv: string; required: boolean };
  scimProvisioning?: {
    enabled: boolean; required: boolean; tokenEnv: string;
    bindHost: "127.0.0.1" | "::1"; port: number; dataFile?: string;
  };
  egress?: { required: boolean; proxyUrl: string };
  siem?: { kind: "splunk-hec" | "webhook"; endpoint: string; tokenEnv: string; required?: boolean; index?: string; source?: string; sourcetype?: string; queueFile?: string };
}
export interface IntegrationCheck {
  id: string; configured: boolean; required: boolean; ok: boolean; detail: string; checkedAt?: string;
}
export interface EnterpriseIntegrationStatus {
  configured: boolean; ready: boolean; reason?: string; checks: IntegrationCheck[];
}
const MAX_CONFIG_BYTES = 128 * 1024;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const CONFIG_ENV = "NAKATA_ENTERPRISE_INTEGRATIONS_FILE";
const DIGEST_ENV = "NAKATA_ENTERPRISE_INTEGRATIONS_SHA256";
const SECRET_NAME = /^[A-Z][A-Z0-9_]{1,127}$/;
const RISK_SCORES = new Set(["Low", "Medium", "High", "Critical", "Unknown"]);
const PROXY_ENV_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy", "NO_PROXY", "no_proxy"] as const;
let proxyEnvironmentSnapshot: Map<(typeof PROXY_ENV_KEYS)[number], string | undefined> | null = null;

function invalid(message: string): never { throw new Error("Enterprise integrations: " + message); }
function object(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid(field + " must be an object.");
  return value as Record<string, unknown>;
}
function text(value: unknown, field: string, max = 2048): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) invalid(field + " must be a non-empty string (max " + max + ").");
  return value.trim();
}
function bool(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") invalid(field + " must be boolean.");
  return value;
}
function optionalPositiveInt(value: unknown, field: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || Number(value) < 60 || Number(value) > 31_536_000) invalid(field + " must be an integer from 60 to 31536000.");
  return Number(value);
}
function secureHttpsUrl(value: unknown, field: string, allowHttp = false): string {
  const raw = text(value, field);
  let parsed: URL;
  try { parsed = new URL(raw); } catch { return invalid(field + " is not a valid URL."); }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) invalid(field + " must not contain credentials, query parameters, or fragments.");
  const loopbackHttp = allowHttp && process.env.NAKATA_ENTERPRISE_ALLOW_LOOPBACK_HTTP_TESTS === "1" &&
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]") && Boolean(parsed.port);
  if (parsed.protocol !== "https:" && !loopbackHttp) {
    invalid(field + " must use HTTPS (loopback HTTP requires NAKATA_ENTERPRISE_ALLOW_LOOPBACK_HTTP_TESTS=1 in tests).");
  }
  return parsed.toString().replace(/\/$/, "");
}
function parseConfig(value: unknown): EnterpriseIntegrationConfig {
  const raw = object(value, "root");
  const allowed = new Set(["version", "identity", "microsoft", "mdm", "edr", "scim", "scimProvisioning", "egress", "siem"]);
  if (Object.keys(raw).some(key => !allowed.has(key))) invalid("unknown root field.");
  if (raw.version !== 1) invalid("unsupported version.");
  const out: EnterpriseIntegrationConfig = { version: 1 };
  if (raw.identity !== undefined) {
    const item = object(raw.identity, "identity");
    const allowedIdentity = ["kind", "required", "issuer", "clientId", "redirectUri", "allowedTenants", "allowedGroups", "allowedEmailDomains", "requiredAmr", "scopes"];
    if (Object.keys(item).some(k => !allowedIdentity.includes(k))) invalid("unknown identity field.");
    if (item.kind !== "oidc") invalid("identity.kind must be oidc.");
    const issuer = secureHttpsUrl(item.issuer, "identity.issuer");
    const redirectUri = text(item.redirectUri, "identity.redirectUri", 512);
    const redirect = new URL(redirectUri);
    const redirectPort = Number(redirect.port);
    if (redirect.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(redirect.hostname) ||
      !Number.isSafeInteger(redirectPort) || redirectPort < 1 || redirectPort > 65_535 ||
      redirect.username || redirect.password || redirect.search || redirect.hash) {
      invalid("identity.redirectUri must be an IP-literal loopback HTTP callback with a valid explicit port (1-65535).");
    }
    const stringList = (value: unknown, field: string): string[] | undefined => {
      if (value === undefined) return undefined;
      if (!Array.isArray(value) || value.length > 256 || value.some(v => typeof v !== "string" || !v.trim() || v.length > 256)) invalid(field + " must be an array of non-empty strings.");
      return [...new Set((value as string[]).map(v => v.trim()))];
    };
    const allowedTenants = stringList(item.allowedTenants, "identity.allowedTenants");
    const allowedGroups = stringList(item.allowedGroups, "identity.allowedGroups");
    const allowedEmailDomains = stringList(item.allowedEmailDomains, "identity.allowedEmailDomains");
    const requiredAmr = stringList(item.requiredAmr, "identity.requiredAmr");
    const scopes = stringList(item.scopes, "identity.scopes");
    out.identity = {
      kind: "oidc", required: bool(item.required, "identity.required"), issuer,
      clientId: text(item.clientId, "identity.clientId", 256), redirectUri,
      ...(allowedTenants ? { allowedTenants } : {}),
      ...(allowedGroups ? { allowedGroups } : {}),
      ...(allowedEmailDomains ? { allowedEmailDomains } : {}),
      ...(requiredAmr ? { requiredAmr } : {}),
      ...(scopes ? { scopes } : {}),
    };
  }
  if (raw.microsoft !== undefined) {
    const item = object(raw.microsoft, "microsoft");
    if (Object.keys(item).some(k => !["tenantId", "clientId", "clientSecretEnv"].includes(k))) invalid("unknown microsoft field.");
    const tenantId = text(item.tenantId, "microsoft.tenantId", 128);
    if (!/^[0-9a-f-]{36}$/i.test(tenantId)) invalid("microsoft.tenantId must be a tenant GUID.");
    out.microsoft = { tenantId, clientId: text(item.clientId, "microsoft.clientId", 128), clientSecretEnv: text(item.clientSecretEnv, "microsoft.clientSecretEnv", 128) };
    if (!SECRET_NAME.test(out.microsoft.clientSecretEnv)) invalid("microsoft.clientSecretEnv must be an environment-variable name.");
  }
  if (raw.mdm !== undefined) {
    const item = object(raw.mdm, "mdm");
    if (Object.keys(item).some(k => !["kind", "required", "deviceIdEnv", "maxLastSyncAgeSeconds"].includes(k))) invalid("unknown mdm field.");
    if (item.kind !== "intune") invalid("mdm.kind must be intune.");
    const deviceIdEnv = item.deviceIdEnv === undefined ? undefined : text(item.deviceIdEnv, "mdm.deviceIdEnv", 128);
    if (deviceIdEnv && !SECRET_NAME.test(deviceIdEnv)) invalid("mdm.deviceIdEnv must be an environment-variable name.");
    out.mdm = { kind: "intune", required: bool(item.required, "mdm.required"), ...(deviceIdEnv ? { deviceIdEnv } : {}), maxLastSyncAgeSeconds: optionalPositiveInt(item.maxLastSyncAgeSeconds, "mdm.maxLastSyncAgeSeconds", 86_400) };
  }
  if (raw.edr !== undefined) {
    const item = object(raw.edr, "edr");
    if (Object.keys(item).some(k => !["kind", "required", "maxLastSeenAgeSeconds", "allowedRiskScores"].includes(k))) invalid("unknown edr field.");
    if (item.kind !== "defender") invalid("edr.kind must be defender.");
    const scores = item.allowedRiskScores === undefined ? ["Low"] : item.allowedRiskScores;
    if (!Array.isArray(scores) || scores.length === 0 || scores.some(v => typeof v !== "string" || !RISK_SCORES.has(v))) invalid("edr.allowedRiskScores contains an unsupported risk score.");
    out.edr = { kind: "defender", required: bool(item.required, "edr.required"), maxLastSeenAgeSeconds: optionalPositiveInt(item.maxLastSeenAgeSeconds, "edr.maxLastSeenAgeSeconds", 86_400), allowedRiskScores: [...new Set(scores as string[])] };
  }
  if ((out.mdm || out.edr) && !out.microsoft) invalid("microsoft credentials are required for Intune/Defender checks.");
  if (raw.scim !== undefined) {
    const item = object(raw.scim, "scim");
    if (Object.keys(item).some(k => !["baseUrl", "tokenEnv", "required"].includes(k))) invalid("unknown scim field.");
    const tokenEnv = text(item.tokenEnv, "scim.tokenEnv", 128);
    if (!SECRET_NAME.test(tokenEnv)) invalid("scim.tokenEnv must be an environment-variable name.");
    out.scim = { baseUrl: secureHttpsUrl(item.baseUrl, "scim.baseUrl"), tokenEnv, required: bool(item.required, "scim.required") };
  }
  if (raw.scimProvisioning !== undefined) {
    const item = object(raw.scimProvisioning, "scimProvisioning");
    if (Object.keys(item).some(k => !["enabled", "required", "tokenEnv", "bindHost", "port", "dataFile"].includes(k))) invalid("unknown scimProvisioning field.");
    const enabled = bool(item.enabled, "scimProvisioning.enabled");
    const required = bool(item.required, "scimProvisioning.required");
    if (required && !enabled) invalid("scimProvisioning.required cannot be true when the service is disabled.");
    const tokenEnv = text(item.tokenEnv, "scimProvisioning.tokenEnv", 128);
    if (!SECRET_NAME.test(tokenEnv)) invalid("scimProvisioning.tokenEnv must be an environment-variable name.");
    const bindHost = item.bindHost === undefined ? "127.0.0.1" : item.bindHost;
    if (bindHost !== "127.0.0.1" && bindHost !== "::1") invalid("scimProvisioning.bindHost must be loopback (127.0.0.1 or ::1); expose it only through a TLS reverse proxy.");
    const port = item.port === undefined ? 8768 : item.port;
    if (!Number.isSafeInteger(port) || Number(port) < 1 || Number(port) > 65_535) invalid("scimProvisioning.port must be an integer from 1 to 65535.");
    const dataFile = item.dataFile === undefined ? undefined : text(item.dataFile, "scimProvisioning.dataFile", 2048);
    if (dataFile !== undefined && !dataFile.startsWith("/")) invalid("scimProvisioning.dataFile must be an absolute path.");
    out.scimProvisioning = { enabled, required, tokenEnv, bindHost, port: Number(port), ...(dataFile ? { dataFile } : {}) };
  }
  if (raw.egress !== undefined) {
    const item = object(raw.egress, "egress");
    if (Object.keys(item).some(k => !["required", "proxyUrl"].includes(k))) invalid("unknown egress field.");
    out.egress = { required: bool(item.required, "egress.required"), proxyUrl: secureHttpsUrl(item.proxyUrl, "egress.proxyUrl") };
  }
  if (raw.siem !== undefined) {
    const item = object(raw.siem, "siem");
    if (Object.keys(item).some(k => !["kind", "endpoint", "tokenEnv", "required", "index", "source", "sourcetype", "queueFile"].includes(k))) invalid("unknown siem field.");
    if (item.kind !== "splunk-hec" && item.kind !== "webhook") invalid("siem.kind must be splunk-hec or webhook.");
    const tokenEnv = text(item.tokenEnv, "siem.tokenEnv", 128);
    if (!SECRET_NAME.test(tokenEnv)) invalid("siem.tokenEnv must be an environment-variable name.");
    out.siem = { kind: item.kind, endpoint: secureHttpsUrl(item.endpoint, "siem.endpoint", true), tokenEnv,
      ...(item.required !== undefined ? { required: bool(item.required, "siem.required") } : {}),
      ...(item.index !== undefined ? { index: text(item.index, "siem.index", 128) } : {}),
      ...(item.source !== undefined ? { source: text(item.source, "siem.source", 256) } : {}),
      ...(item.sourcetype !== undefined ? { sourcetype: text(item.sourcetype, "siem.sourcetype", 256) } : {}),
      ...(item.queueFile !== undefined ? { queueFile: text(item.queueFile, "siem.queueFile", 2048) } : {}) };
    if (out.siem.queueFile && !out.siem.queueFile.startsWith("/")) invalid("siem.queueFile must be an absolute path.");
  }
  return out;
}

export function loadEnterpriseIntegrationConfig(env: NodeJS.ProcessEnv = process.env): EnterpriseIntegrationConfig | null {
  const file = env[CONFIG_ENV]?.trim();
  const expected = env[DIGEST_ENV]?.trim().toLowerCase();
  if (!file && !expected) return null;
  if (!file || !expected || !/^[a-f0-9]{64}$/.test(expected)) invalid("managed file path and SHA-256 pin are both required.");
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) invalid("config must be a regular file no larger than 128 KiB.");
    if ((stat.mode & 0o022) !== 0) invalid("config must not be group/world writable.");
    if (typeof process.getuid === "function" && stat.uid !== 0 && stat.uid !== process.getuid()) invalid("config owner must be root or the current service account.");
    const bytes = readFileSync(fd);
    if (createHash("sha256").update(bytes).digest("hex") !== expected) invalid("config SHA-256 does not match the managed pin.");
    return parseConfig(JSON.parse(bytes.toString("utf8")) as unknown);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Enterprise integrations:")) throw error;
    return invalid(error instanceof SyntaxError ? "config is not valid JSON." : "config is missing, is a symlink, or is unreadable.");
  } finally { if (fd !== undefined) closeSync(fd); }
}
export function enterpriseIntegrationsRequired(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NAKATA_ENTERPRISE_INTEGRATIONS_REQUIRED === "1";
}
export function integrationConfigStatus(): { configured: boolean; required: boolean; reason?: string } {
  try {
    const config = loadEnterpriseIntegrationConfig();
    if (!config) return { configured: false, required: enterpriseIntegrationsRequired(), reason: "Managed integrations file is not configured." };
    return { configured: true, required: enterpriseIntegrationsRequired() };
  } catch (error) {
    return { configured: false, required: true, reason: error instanceof Error ? error.message : "Integration configuration invalid." };
  }
}
export function applyEnterpriseEgressProxy(config = loadEnterpriseIntegrationConfig()): IntegrationCheck {
  const proxy = config?.egress;
  if (!proxy) return { id: "egress-proxy", configured: false, required: enterpriseIntegrationsRequired(), ok: !enterpriseIntegrationsRequired(), detail: "No managed egress proxy configured." };
  try {
    assertEnterpriseIntegrationEndpointAllowed(proxy.proxyUrl);
    if (!proxyEnvironmentSnapshot) {
      proxyEnvironmentSnapshot = new Map(PROXY_ENV_KEYS.map(key => [key, process.env[key]]));
    }
    process.env.HTTP_PROXY = proxy.proxyUrl; process.env.HTTPS_PROXY = proxy.proxyUrl; process.env.ALL_PROXY = proxy.proxyUrl;
    process.env.http_proxy = proxy.proxyUrl; process.env.https_proxy = proxy.proxyUrl; process.env.all_proxy = proxy.proxyUrl;
    delete process.env.NO_PROXY; delete process.env.no_proxy;
    return { id: "egress-proxy", configured: true, required: proxy.required, ok: true, detail: "Managed proxy applied to Bun fetch and inherited child processes." };
  } catch (error) {
    return { id: "egress-proxy", configured: true, required: proxy.required, ok: false, detail: error instanceof Error ? error.message : "Proxy rejected." };
  }
}

async function boundedBytes(response: Response, limit: number, label: string): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > limit) invalid(label + " exceeds " + limit + " bytes.");
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > limit) {
        await reader.cancel();
        invalid(label + " exceeds " + limit + " bytes.");
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
async function boundedJson(response: Response): Promise<Record<string, unknown>> {
  const bytes = await boundedBytes(response, MAX_RESPONSE_BYTES, "integration API response");
  const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
  return object(value, "API response");
}
async function fetchJson(url: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
  assertEnterpriseIntegrationEndpointAllowed(url);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await fetch(url, { ...init, signal: init.signal ?? controller.signal, cache: "no-store", redirect: "error" });
    if (!response.ok) throw new Error("HTTP " + response.status + " from " + new URL(url).hostname);
    return await boundedJson(response);
  } finally { clearTimeout(timeout); }
}
function envSecret(name: string): string {
  const value = process.env[name];
  if (!value?.trim()) invalid("required secret environment variable " + name + " is missing.");
  return value.trim();
}
export interface MicrosoftEndpointOverrides {
  /** Test-only local issuer override; production defaults to Microsoft Entra ID. */
  authorityBaseUrl?: string;
  /** Test-only local API override; production defaults to Microsoft Graph. */
  graphBaseUrl?: string;
  /** Test-only local API override; production defaults to Defender for Endpoint. */
  defenderBaseUrl?: string;
}

function providerBaseUrl(override: string | undefined, fallback: string, field: string): string {
  if (override === undefined) return fallback;
  if (process.env.NAKATA_ENTERPRISE_ALLOW_LOOPBACK_HTTP_TESTS !== "1") {
    invalid(field + " endpoint overrides are disabled outside the explicit loopback test mode.");
  }
  let parsed: URL;
  try { parsed = new URL(override); } catch { return invalid(field + " test override is not a valid URL."); }
  if (parsed.protocol !== "http:" ||
      (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "[::1]") ||
      !parsed.port || parsed.username || parsed.password || parsed.search || parsed.hash) {
    invalid(field + " test override is restricted to explicit IP-literal loopback HTTP URLs.");
  }
  return parsed.toString().replace(/\/$/, "");
}

async function microsoftToken(
  resource: "https://graph.microsoft.com/.default" | "https://api.security.microsoft.com/.default",
  config: EnterpriseIntegrationConfig,
  authorityBaseUrl?: string,
): Promise<string> {
  const ms = config.microsoft;
  if (!ms) invalid("Microsoft application credentials are not configured.");
  const authority = providerBaseUrl(authorityBaseUrl, "https://login.microsoftonline.com", "Microsoft authority");
  const endpoint = new URL(ms.tenantId + "/oauth2/v2.0/token", authority + "/").toString();
  assertEnterpriseIntegrationEndpointAllowed(endpoint);
  const body = new URLSearchParams({ client_id: ms.clientId, client_secret: envSecret(ms.clientSecretEnv), grant_type: "client_credentials", scope: resource });
  const data = await fetchJson(endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body });
  if (typeof data.access_token !== "string" || !data.access_token) invalid("Microsoft identity response has no access token.");
  return data.access_token;
}
function isoAge(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return null;
  return Math.max(0, (Date.now() - timestamp) / 1000);
}
function odataString(value: string): string { return "'" + value.replace(/'/g, "''") + "'"; }

export function restoreEnterpriseEgressProxy(): void {
  if (!proxyEnvironmentSnapshot) return;
  for (const key of PROXY_ENV_KEYS) {
    const value = proxyEnvironmentSnapshot.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  proxyEnvironmentSnapshot = null;
}

export async function checkIntuneCompliance(
  config = loadEnterpriseIntegrationConfig(),
  endpoints: MicrosoftEndpointOverrides = {},
): Promise<IntegrationCheck> {
  const mdm = config?.mdm;
  if (!mdm) return { id: "mdm-intune", configured: false, required: enterpriseIntegrationsRequired(), ok: !enterpriseIntegrationsRequired(), detail: "Intune is not configured." };
  try {
    const token = await microsoftToken("https://graph.microsoft.com/.default", config!, endpoints.authorityBaseUrl);
    const deviceId = mdm.deviceIdEnv ? process.env[mdm.deviceIdEnv]?.trim() : undefined;
    const deviceName = process.env.NAKATA_ENTERPRISE_DEVICE_NAME?.trim() || hostname();
    const filter = deviceId ? "azureADDeviceId eq " + odataString(deviceId) : "deviceName eq " + odataString(deviceName);
    const graphBase = providerBaseUrl(endpoints.graphBaseUrl, "https://graph.microsoft.com", "Microsoft Graph");
    const url = new URL("/v1.0/deviceManagement/managedDevices", graphBase);
    url.searchParams.set("$filter", filter);
    url.searchParams.set("$select", "id,deviceName,azureADDeviceId,complianceState,lastSyncDateTime,operatingSystem");
    const data = await fetchJson(url.toString(), { headers: { authorization: "Bearer " + token } });
    const devices = Array.isArray(data.value) ? data.value.filter(v => v && typeof v === "object") as Record<string, unknown>[] : [];
    if (devices.length !== 1) throw new Error("Expected exactly one matching Intune device; found " + devices.length + ".");
    const device = devices[0]!;
    if (deviceId && device.azureADDeviceId !== deviceId) throw new Error("Intune returned a different Azure AD device than the requested device ID.");
    if (!deviceId && device.deviceName !== deviceName) throw new Error("Intune returned a different managed-device name.");
    if (device.complianceState !== "compliant") throw new Error("Intune device is " + String(device.complianceState ?? "unknown") + ", not compliant.");
    const age = isoAge(device.lastSyncDateTime);
    if (age === null || age > (mdm.maxLastSyncAgeSeconds ?? 86_400)) throw new Error("Intune device sync is missing or stale.");
    return { id: "mdm-intune", configured: true, required: mdm.required, ok: true, detail: "Compliant · last sync " + Math.floor(age / 60) + " minutes ago.", checkedAt: new Date().toISOString() };
  } catch (error) {
    return { id: "mdm-intune", configured: true, required: mdm.required, ok: false, detail: error instanceof Error ? error.message : "Intune compliance check failed.", checkedAt: new Date().toISOString() };
  }
}
export async function checkDefenderEndpoint(
  config = loadEnterpriseIntegrationConfig(),
  endpoints: MicrosoftEndpointOverrides = {},
): Promise<IntegrationCheck> {
  const edr = config?.edr;
  if (!edr) return { id: "edr-defender", configured: false, required: enterpriseIntegrationsRequired(), ok: !enterpriseIntegrationsRequired(), detail: "Defender for Endpoint is not configured." };
  try {
    const token = await microsoftToken("https://api.security.microsoft.com/.default", config!, endpoints.authorityBaseUrl);
    const deviceName = process.env.NAKATA_ENTERPRISE_DEVICE_NAME?.trim() || hostname();
    const defenderBase = providerBaseUrl(endpoints.defenderBaseUrl, "https://api.security.microsoft.com", "Defender API");
    const url = new URL("/api/machines", defenderBase);
    url.searchParams.set("$filter", "computerDnsName eq " + odataString(deviceName));
    const data = await fetchJson(url.toString(), { headers: { authorization: "Bearer " + token } });
    const machines = Array.isArray(data.value) ? data.value.filter(v => v && typeof v === "object") as Record<string, unknown>[] : [];
    if (machines.length !== 1) throw new Error("Expected exactly one Defender machine; found " + machines.length + ".");
    const machine = machines[0]!;
    if (machine.computerDnsName !== deviceName) throw new Error("Defender returned a different endpoint than the requested device name.");
    if (machine.healthStatus !== "Active") throw new Error("Defender sensor health is " + String(machine.healthStatus ?? "unknown") + ".");
    const allowed = edr.allowedRiskScores ?? ["Low"];
    if (typeof machine.riskScore !== "string" || !allowed.includes(machine.riskScore)) throw new Error("Defender risk score is " + String(machine.riskScore ?? "unknown") + " and is not allowed.");
    const age = isoAge(machine.lastSeen);
    if (age === null || age > (edr.maxLastSeenAgeSeconds ?? 86_400)) throw new Error("Defender machine telemetry is missing or stale.");
    return { id: "edr-defender", configured: true, required: edr.required, ok: true, detail: "Sensor active · risk " + machine.riskScore + " · last seen " + Math.floor(age / 60) + " minutes ago.", checkedAt: new Date().toISOString() };
  } catch (error) {
    return { id: "edr-defender", configured: true, required: edr.required, ok: false, detail: error instanceof Error ? error.message : "Defender health check failed.", checkedAt: new Date().toISOString() };
  }
}
export async function checkScimProvisioning(userName: string, config = loadEnterpriseIntegrationConfig()): Promise<IntegrationCheck> {
  const scim = config?.scim;
  if (!scim) return { id: "directory-scim", configured: false, required: enterpriseIntegrationsRequired(), ok: !enterpriseIntegrationsRequired(), detail: "SCIM directory lookup is not configured." };
  try {
    const escaped = userName.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    const url = new URL(scim.baseUrl.replace(/\/$/, "") + "/Users");
    url.searchParams.set("filter", 'userName eq "' + escaped + '"');
    url.searchParams.set("attributes", "id,userName,active,groups");
    const data = await fetchJson(url.toString(), { headers: { authorization: "Bearer " + envSecret(scim.tokenEnv), accept: "application/scim+json, application/json" } });
    const resources = Array.isArray(data.Resources) ? data.Resources.filter(v => v && typeof v === "object") as Record<string, unknown>[] : [];
    if (resources.length !== 1) throw new Error("Expected exactly one provisioned SCIM user; found " + resources.length + ".");
    if (resources[0]!.active !== true) throw new Error("SCIM user is inactive or deprovisioned.");
    return { id: "directory-scim", configured: true, required: scim.required, ok: true, detail: "User is provisioned and active.", checkedAt: new Date().toISOString() };
  } catch (error) {
    return { id: "directory-scim", configured: true, required: scim.required, ok: false, detail: error instanceof Error ? error.message : "SCIM lookup failed.", checkedAt: new Date().toISOString() };
  }
}
export async function checkEnterpriseIntegrations(options: { userName?: string } = {}): Promise<EnterpriseIntegrationStatus> {
  let config: EnterpriseIntegrationConfig | null;
  try { config = loadEnterpriseIntegrationConfig(); }
  catch (error) { return { configured: false, ready: false, reason: error instanceof Error ? error.message : "Integration config invalid.", checks: [] }; }
  const required = enterpriseIntegrationsRequired();
  if (!config) return { configured: false, ready: !required, ...(required ? { reason: "Managed integrations configuration is required." } : {}), checks: [] };
  const egressCheck = applyEnterpriseEgressProxy(config);
  const checks: IntegrationCheck[] = [{ ...egressCheck, required: !!config.egress || required }];
  if (!egressCheck.ok) {
    const blockedReason = "Integration checks stopped because the managed egress proxy could not be applied; direct-network fallback is prohibited.";
    if (config.mdm) checks.push({ id: "mdm-intune", configured: true, required: config.mdm.required || required, ok: false, detail: blockedReason });
    else if (required) checks.push({ id: "mdm-intune", configured: false, required: true, ok: false, detail: "Required MDM check was not run because egress is unavailable." });
    if (config.edr) checks.push({ id: "edr-defender", configured: true, required: config.edr.required || required, ok: false, detail: blockedReason });
    else if (required) checks.push({ id: "edr-defender", configured: false, required: true, ok: false, detail: "Required EDR check was not run because egress is unavailable." });
    if (config.scim) checks.push({ id: "directory-scim", configured: true, required: config.scim.required, ok: false, detail: blockedReason });
    else checks.push({ id: "directory-scim", configured: false, required: false, ok: true, detail: "No outbound SCIM directory lookup configured." });
    checks.push(await checkEnterpriseScimProvisioningService(config, required));
    if (config.siem) checks.push({ id: "siem", configured: true, required: config.siem.required === true || required, ok: false, detail: blockedReason });
    else if (required) checks.push({ id: "siem", configured: false, required: true, ok: false, detail: "Required SIEM check was not run because egress is unavailable." });
    return { configured: true, ready: false, reason: blockedReason, checks };
  }
  if (config.mdm) checks.push({ ...(await checkIntuneCompliance(config)), required: config.mdm.required || required });
  else if (required) checks.push({ id: "mdm-intune", configured: false, required: true, ok: false, detail: "Required MDM provider is not configured." });
  if (config.edr) checks.push({ ...(await checkDefenderEndpoint(config)), required: config.edr.required || required });
  else if (required) checks.push({ id: "edr-defender", configured: false, required: true, ok: false, detail: "Required EDR provider is not configured." });
  if (config.scim && options.userName) checks.push({ ...(await checkScimProvisioning(options.userName, config)), required: config.scim.required });
  else if (config.scim) checks.push({ id: "directory-scim", configured: true, required: config.scim.required, ok: !config.scim.required, detail: "Outbound SCIM check requires an authenticated username." });
  else checks.push({ id: "directory-scim", configured: false, required: false, ok: true, detail: "No outbound SCIM directory lookup configured." });
  checks.push(await checkEnterpriseScimProvisioningService(config, required));
  if (config.siem) {
    const secretReady = !!process.env[config.siem.tokenEnv]?.trim();
    try {
      const queue = getEnterpriseSiemQueueStatus(config);
      const ok = secretReady;
      checks.push({
        id: "siem", configured: true, required: config.siem.required === true || required, ok,
        detail: !secretReady ? "Secret " + config.siem.tokenEnv + " is missing." :
          config.siem.kind + " destination configured · " + queue.pending + " durable event(s) pending · " + queue.leased + " leased.",
      });
    } catch (error) {
      checks.push({
        id: "siem", configured: true, required: config.siem.required === true || required, ok: false,
        detail: "Durable SIEM outbox is unavailable: " + (error instanceof Error ? error.message : "unknown error"),
      });
    }
  } else checks.push({ id: "siem", configured: false, required, ok: !required, detail: "No SIEM destination configured." });
  const ready = checks.every(check => !check.required || check.ok);
  return { configured: true, ready, ...(ready ? {} : { reason: "One or more required enterprise integration checks failed." }), checks };
}

export interface EnterpriseAuditEvent {
  action: string; outcome: "success" | "failure" | "blocked" | "info";
  actor?: string; sessionId?: string; resource?: string; reason?: string;
  attributes?: Record<string, string | number | boolean | null>; timestamp?: string;
}
export function isEnterpriseSiemRequired(): boolean {
  try {
    return enterpriseIntegrationsRequired() || loadEnterpriseIntegrationConfig()?.siem?.required === true;
  } catch {
    return true;
  }
}
async function deliverClaimedEnterpriseAuditEvent(
  config: EnterpriseIntegrationConfig,
  entry: import("./enterprise-siem-outbox.ts").EnterpriseSiemQueueEntry,
): Promise<void> {
  const siem = config.siem;
  if (!siem) throw new Error("SIEM destination is not configured.");
  const token = envSecret(siem.tokenEnv);
  assertEnterpriseIntegrationEndpointAllowed(siem.endpoint);
  const timestamp = entry.event.timestamp ?? new Date().toISOString();
  const epoch = Date.parse(timestamp);
  if (!Number.isFinite(epoch)) throw new Error("SIEM audit event timestamp is invalid.");
  const event = { ...entry.event, eventId: entry.eventId };
  const body = siem.kind === "splunk-hec"
    ? JSON.stringify({
        time: Math.floor(epoch / 1000), host: hostname(),
        source: siem.source ?? "nakata-enterprise-security",
        sourcetype: siem.sourcetype ?? "_json",
        ...(siem.index ? { index: siem.index } : {}),
        event,
      })
    : JSON.stringify(event);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5_000);
  try {
    const response = await fetch(siem.endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: siem.kind === "splunk-hec" ? "Splunk " + token : "Bearer " + token,
        "idempotency-key": entry.eventId,
      },
      body, signal: controller.signal, cache: "no-store", redirect: "error",
    });
    if (!response.ok) throw new Error("SIEM delivery failed: HTTP " + response.status + ".");
    if (siem.kind === "splunk-hec") {
      const acknowledgement = await boundedJson(response);
      if (acknowledgement.code !== 0) throw new Error("Splunk HEC rejected the audit event (code " + String(acknowledgement.code ?? "unknown") + ").");
    } else {
      await response.body?.cancel();
    }
  } finally {
    clearTimeout(timeout);
  }
}

async function deliverEnterpriseAuditEventById(config: EnterpriseIntegrationConfig, eventId: string): Promise<void> {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const claim = claimEnterpriseSiemEvent(config, eventId);
    if (claim) {
      try {
        await deliverClaimedEnterpriseAuditEvent(config, claim);
        acknowledgeEnterpriseSiemEvent(config, claim.eventId, claim.leaseId!);
        return;
      } catch (error) {
        failEnterpriseSiemEvent(config, claim.eventId, claim.leaseId!, error);
        throw error;
      }
    }
    const current = getEnterpriseSiemQueueEntry(config, eventId);
    if (!current) return; // Another process delivered and acknowledged it.
    if (!current.leaseUntil || current.leaseUntil <= Date.now()) {
      if (current.nextAttemptAt > Date.now()) {
        throw new Error("Audit event is durably queued for retry after a previous delivery failure.");
      }
      continue;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error("Audit event is durably queued but another process still holds its delivery lease.");
}

export async function flushEnterpriseAuditQueue(options: { limit?: number } = {}): Promise<{ delivered: number; failed: number; pending: number }> {
  const config = loadEnterpriseIntegrationConfig();
  if (!config?.siem) return { delivered: 0, failed: 0, pending: 0 };
  const initialQueue = getEnterpriseSiemQueueStatus(config);
  if (initialQueue.pending === 0) return { delivered: 0, failed: 0, pending: 0 };
  const proxy = applyEnterpriseEgressProxy(config);
  if (!proxy.ok && (proxy.configured || proxy.required || enterpriseIntegrationsRequired())) {
    throw new Error("SIEM retry paused because the required enterprise egress proxy is unavailable: " + proxy.detail);
  }
  const limit = options.limit ?? 50;
  const ids = listDueEnterpriseSiemEventIds(config, limit);
  let delivered = 0;
  let failed = 0;
  for (const eventId of ids) {
    const claim = claimEnterpriseSiemEvent(config, eventId);
    if (!claim) continue;
    try {
      await deliverClaimedEnterpriseAuditEvent(config, claim);
      acknowledgeEnterpriseSiemEvent(config, claim.eventId, claim.leaseId!);
      delivered += 1;
    } catch (error) {
      failEnterpriseSiemEvent(config, claim.eventId, claim.leaseId!, error);
      failed += 1;
    }
  }
  return { delivered, failed, pending: getEnterpriseSiemQueueStatus(config).pending };
}

export async function sendEnterpriseAuditEvent(event: EnterpriseAuditEvent): Promise<void> {
  const config = loadEnterpriseIntegrationConfig();
  const siem = config?.siem;
  if (!siem) {
    if (enterpriseIntegrationsRequired()) {
      throw new Error("Mandatory enterprise SIEM destination is not configured; audit event was not sent.");
    }
    return;
  }
  const timestamp = event.timestamp ?? new Date().toISOString();
  if (!Number.isFinite(Date.parse(timestamp))) throw new Error("SIEM audit event timestamp is invalid.");
  const sanitized: EnterpriseAuditEvent = {
    action: event.action.slice(0, 128), outcome: event.outcome,
    ...(event.actor ? { actor: event.actor.slice(0, 256) } : {}),
    ...(event.sessionId ? { sessionId: event.sessionId.slice(0, 180) } : {}),
    ...(event.resource ? { resource: event.resource.slice(0, 256) } : {}),
    ...(event.reason ? { reason: event.reason.slice(0, 512) } : {}),
    ...(event.attributes ? { attributes: Object.fromEntries(Object.entries(event.attributes).slice(0, 32)) } : {}),
    timestamp,
  };
  // Persist before any network attempt. A crash or outage can no longer erase
  // the audit event; the queue is retried by the plugin's background flusher.
  const pendingBefore = getEnterpriseSiemQueueStatus(config).pending;
  const eventId = enqueueEnterpriseSiemEvent(config, sanitized);
  const proxy = applyEnterpriseEgressProxy(config);
  if (!proxy.ok && (proxy.configured || proxy.required || enterpriseIntegrationsRequired())) {
    const reason = "Required enterprise egress proxy is unavailable: " + proxy.detail;
    const claim = claimEnterpriseSiemEvent(config, eventId);
    if (claim) failEnterpriseSiemEvent(config, eventId, claim.leaseId!, reason);
    throw new Error("SIEM audit event " + eventId + " was durably queued; " + reason);
  }
  try {
    // Required audit mode drains older events first. A successful delivery of
    // the newest event must not hide an earlier outage backlog from the gate.
    if (isEnterpriseSiemRequired() && pendingBefore > 0) {
      await flushEnterpriseAuditQueue({ limit: 500 });
      const backlog = getEnterpriseSiemQueueStatus(config);
      if (backlog.pending > 0) {
        throw new Error("Required SIEM audit backlog remains (" + backlog.pending + " pending); protected tool execution is blocked.");
      }
    } else {
      await deliverEnterpriseAuditEventById(config, eventId);
    }
    if (isEnterpriseSiemRequired()) {
      const backlog = getEnterpriseSiemQueueStatus(config);
      if (backlog.pending > 0) {
        throw new Error("Required SIEM audit backlog remains (" + backlog.pending + " pending); protected tool execution is blocked.");
      }
    }
  } catch (error) {
    throw new Error(
      "SIEM audit event " + eventId + " was durably queued or retained for retry: " +
      (error instanceof Error ? error.message : "delivery failed"),
    );
  }
}
