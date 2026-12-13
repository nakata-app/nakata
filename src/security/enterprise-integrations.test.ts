import { afterEach, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyEnterpriseEgressProxy,
  checkEnterpriseIntegrations,
  checkDefenderEndpoint,
  checkIntuneCompliance,
  checkScimProvisioning,
  loadEnterpriseIntegrationConfig,
  isEnterpriseSiemRequired,
  restoreEnterpriseEgressProxy,
  sendEnterpriseAuditEvent,
  flushEnterpriseAuditQueue,
  type EnterpriseIntegrationConfig,
} from "./enterprise-integrations.ts";
import { activateEnterpriseSecurityAddon, deactivateEnterpriseSecurityAddon } from "./enterprise-policy.ts";
import { verifyEnterpriseIdToken } from "./enterprise-oidc.ts";
import { checkEnterpriseScimProvisioningService, createEnterpriseScimHandler } from "./enterprise-scim-service.ts";
import {
  claimEnterpriseSiemEvent,
  enqueueEnterpriseSiemEvent,
  failEnterpriseSiemEvent,
  getEnterpriseSiemQueueStatus,
} from "./enterprise-siem-outbox.ts";

const envKeys = [
  "NAKATA_ENTERPRISE_INTEGRATIONS_FILE",
  "NAKATA_ENTERPRISE_INTEGRATIONS_SHA256",
  "NAKATA_ENTERPRISE_POLICY_FILE",
  "NAKATA_ENTERPRISE_POLICY_SHA256",
  "NAKATA_ENTERPRISE_SECURITY_REQUIRED",
  "NAKATA_ENTERPRISE_INTEGRATIONS_REQUIRED",
  "NAKATA_ENTERPRISE_ALLOW_LOOPBACK_HTTP_TESTS",
  "NAKATA_ENTERPRISE_DEVICE_NAME",
  "INTUNE_DEVICE_ID",
  "MS_GRAPH_SECRET",
  "SCIM_TEST_TOKEN",
  "SCIM_SERVICE_TOKEN",
  "SIEM_TEST_TOKEN",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy", "NO_PROXY", "no_proxy",
] as const;
const previousEnv = new Map(envKeys.map(key => [key, process.env[key]]));
const originalFetch = globalThis.fetch;
const tempDirs: string[] = [];
const oidcFixtureServers: Array<ReturnType<typeof Bun.serve>> = [];
afterEach(() => {
  for (const key of envKeys) {
    const value = previousEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  globalThis.fetch = originalFetch;
  for (const server of oidcFixtureServers.splice(0)) server.stop(true);
  deactivateEnterpriseSecurityAddon();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function managedConfig(value: unknown): void {
  const dir = mkdtempSync(join(tmpdir(), "nakata-enterprise-integrations-"));
  tempDirs.push(dir);
  const path = join(dir, "integrations.json");
  const config = value && typeof value === "object" ? value as Record<string, unknown> : null;
  const siem = config?.siem && typeof config.siem === "object" ? config.siem as Record<string, unknown> : null;
  if (siem && !siem.queueFile) siem.queueFile = join(dir, "siem-outbox.json");
  const bytes = Buffer.from(JSON.stringify(value));
  writeFileSync(path, bytes, { mode: 0o600 });
  chmodSync(path, 0o600);
  process.env.NAKATA_ENTERPRISE_INTEGRATIONS_FILE = path;
  process.env.NAKATA_ENTERPRISE_INTEGRATIONS_SHA256 = createHash("sha256").update(bytes).digest("hex");
}
function installFetch(handler: (url: URL, init?: RequestInit) => Response | Promise<Response>): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
    handler(new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url), init)) as typeof fetch;
}
function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}
const microsoftConfig: EnterpriseIntegrationConfig = {
  version: 1,
  microsoft: { tenantId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", clientId: "client-id", clientSecretEnv: "MS_GRAPH_SECRET" },
  mdm: { kind: "intune", required: true, deviceIdEnv: "INTUNE_DEVICE_ID", maxLastSyncAgeSeconds: 3600 },
  edr: { kind: "defender", required: true, allowedRiskScores: ["Low"], maxLastSeenAgeSeconds: 3600 },
};

describe("Enterprise integration configuration", () => {
  test("loads only integrity-pinned owner-only configuration", () => {
    const value = {
      version: 1,
      identity: { kind: "oidc", required: true, issuer: "https://login.example.test/tenant", clientId: "nakata-client", redirectUri: "http://127.0.0.1:8765/callback", allowedGroups: ["admins"], requiredAmr: ["mfa"] },
      scimProvisioning: { enabled: true, required: true, tokenEnv: "SCIM_SERVICE_TOKEN", bindHost: "127.0.0.1", port: 8768 },
    };
    managedConfig(value);
    expect(loadEnterpriseIntegrationConfig()).toMatchObject({
      version: 1,
      identity: { kind: "oidc", required: true, clientId: "nakata-client", allowedGroups: ["admins"], requiredAmr: ["mfa"] },
      scimProvisioning: { enabled: true, required: true, tokenEnv: "SCIM_SERVICE_TOKEN", bindHost: "127.0.0.1", port: 8768 },
    });
  });

  test("rejects non-loopback SCIM bind configuration", () => {
    managedConfig({ version: 1, scimProvisioning: { enabled: true, required: true, tokenEnv: "SCIM_SERVICE_TOKEN", bindHost: "0.0.0.0", port: 8768 } });
    expect(() => loadEnterpriseIntegrationConfig()).toThrow("must be loopback");
  });

  test("rejects a modified integration file whose pin no longer matches", () => {
    managedConfig({ version: 1 });
    process.env.NAKATA_ENTERPRISE_INTEGRATIONS_SHA256 = "0".repeat(64);
    expect(() => loadEnterpriseIntegrationConfig()).toThrow("SHA-256 does not match");
  });

  test("rejects non-loopback OIDC callback addresses", () => {
    const value = {
      version: 1,
      identity: { kind: "oidc", required: true, issuer: "https://login.example.test", clientId: "client", redirectUri: "https://attacker.example/callback" },
    };
    managedConfig(value);
    expect(() => loadEnterpriseIntegrationConfig()).toThrow("loopback HTTP callback");
  });
});

describe("Managed network egress", () => {
  test("applies the configured proxy to Bun/process traffic and removes inherited bypass lists", () => {
    process.env.NO_PROXY = "localhost,.corp.example";
    process.env.no_proxy = "localhost,.corp.example";
    const result = applyEnterpriseEgressProxy({
      version: 1,
      egress: { required: true, proxyUrl: "https://proxy.example.test:8443" },
    });
    expect(result).toMatchObject({ id: "egress-proxy", configured: true, required: true, ok: true });
    expect(process.env.HTTPS_PROXY).toBe("https://proxy.example.test:8443");
    expect(process.env.ALL_PROXY).toBe("https://proxy.example.test:8443");
    expect(process.env.NO_PROXY).toBeUndefined();
    expect(process.env.no_proxy).toBeUndefined();
    restoreEnterpriseEgressProxy();
    expect(process.env.NO_PROXY).toBe("localhost,.corp.example");
    expect(process.env.no_proxy).toBe("localhost,.corp.example");
  });

  test("routes a real Bun fetch through the managed proxy after stripping NO_PROXY bypasses", async () => {
    let receivedUrl = "";
    const proxyServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        receivedUrl = request.url;
        return new Response("proxied-by-enterprise-test-fixture", { status: 200 });
      },
    });
    try {
      process.env.NO_PROXY = "proxy-test.invalid";
      process.env.no_proxy = "proxy-test.invalid";
      const proxy = applyEnterpriseEgressProxy({
        version: 1,
        egress: { required: true, proxyUrl: `http://127.0.0.1:${proxyServer.port}` },
      });
      expect(proxy).toMatchObject({ id: "egress-proxy", configured: true, required: true, ok: true });
      expect(process.env.NO_PROXY).toBeUndefined();
      expect(process.env.no_proxy).toBeUndefined();
      const response = await fetch("http://proxy-test.invalid/enterprise-egress-check");
      expect(await response.text()).toBe("proxied-by-enterprise-test-fixture");
      expect(receivedUrl).toBe("http://proxy-test.invalid/enterprise-egress-check");
    } finally {
      restoreEnterpriseEgressProxy();
      proxyServer.stop(true);
    }
  });

  test("treats missing SCIM and SIEM as required gaps in mandatory integration mode", async () => {
    managedConfig({ version: 1 });
    process.env.NAKATA_ENTERPRISE_INTEGRATIONS_REQUIRED = "1";
    const status = await checkEnterpriseIntegrations();
    expect(status.ready).toBe(false);
    expect(status.checks).toContainEqual(expect.objectContaining({ id: "scim-provisioning", configured: false, required: true, ok: false }));
    expect(status.checks).toContainEqual(expect.objectContaining({ id: "siem", configured: false, required: true, ok: false }));
  });

  test("mandatory integration mode fails closed on SIEM outages even when the connector flag is false", async () => {
    process.env.SIEM_TEST_TOKEN = "splunk-test-token";
    process.env.NAKATA_ENTERPRISE_INTEGRATIONS_REQUIRED = "1";
    managedConfig({
      version: 1,
      egress: { required: true, proxyUrl: "https://proxy.example.test:8443" },
      siem: { kind: "splunk-hec", endpoint: "https://splunk.example.test/services/collector/event", tokenEnv: "SIEM_TEST_TOKEN", required: false },
    });
    expect(isEnterpriseSiemRequired()).toBe(true);
    installFetch(() => { throw new Error("simulated SIEM outage"); });
    await expect(sendEnterpriseAuditEvent({ action: "tool.attempt", outcome: "info" })).rejects.toThrow("simulated SIEM outage");
    expect(getEnterpriseSiemQueueStatus(loadEnterpriseIntegrationConfig()!).pending).toBe(1);
  });

  test("mandatory integration mode rejects a missing SIEM instead of silently dropping audit events", async () => {
    process.env.NAKATA_ENTERPRISE_INTEGRATIONS_REQUIRED = "1";
    managedConfig({ version: 1 });
    expect(isEnterpriseSiemRequired()).toBe(true);
    await expect(sendEnterpriseAuditEvent({ action: "tool.attempt", outcome: "info" })).rejects.toThrow("Mandatory enterprise SIEM destination is not configured");
  });

  test("does not make direct provider calls when a configured proxy cannot be applied", async () => {
    managedConfig({
      version: 1,
      microsoft: { tenantId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", clientId: "client-id", clientSecretEnv: "MS_GRAPH_SECRET" },
      mdm: { kind: "intune", required: true, deviceIdEnv: "INTUNE_DEVICE_ID" },
      edr: { kind: "defender", required: true },
      egress: { required: true, proxyUrl: "https://proxy.example.test:8443" },
    });
    delete process.env.NAKATA_ENTERPRISE_POLICY_FILE;
    activateEnterpriseSecurityAddon();
    let outboundRequests = 0;
    installFetch(() => { outboundRequests++; return json({}); });
    const result = await checkEnterpriseIntegrations();
    expect(result.ready).toBe(false);
    expect(result.checks).toContainEqual(expect.objectContaining({ id: "egress-proxy", ok: false, required: true }));
    expect(outboundRequests).toBe(0);
  });
});

describe("Microsoft device posture", () => {
  test("checks Intune and Defender posture through real loopback OAuth and API HTTP endpoints", async () => {
    process.env.NAKATA_ENTERPRISE_ALLOW_LOOPBACK_HTTP_TESTS = "1";
    process.env.MS_GRAPH_SECRET = "loopback-only-test-secret";
    process.env.INTUNE_DEVICE_ID = "device-123";
    process.env.NAKATA_ENTERPRISE_DEVICE_NAME = "device.example.test";
    const observed: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        observed.push(request.method + " " + url.pathname);
        if (request.method === "POST" && url.pathname.endsWith("/oauth2/v2.0/token")) {
          const form = new URLSearchParams(await request.text());
          if (form.get("client_secret") !== "loopback-only-test-secret") return json({ error: "invalid_client" }, 401);
          const scope = form.get("scope") ?? "";
          return json({ access_token: scope.startsWith("https://graph.microsoft.com/") ? "graph-loopback-token" : "defender-loopback-token" });
        }
        if (request.method === "GET" && url.pathname === "/v1.0/deviceManagement/managedDevices") {
          if (request.headers.get("authorization") !== "Bearer graph-loopback-token") return json({ error: "unauthorized" }, 401);
          expect(url.searchParams.get("$filter")).toContain("device-123");
          return json({ value: [{
            id: "managed-1", azureADDeviceId: "device-123", complianceState: "compliant",
            lastSyncDateTime: new Date().toISOString(), operatingSystem: "macOS",
          }] });
        }
        if (request.method === "GET" && url.pathname === "/api/machines") {
          if (request.headers.get("authorization") !== "Bearer defender-loopback-token") return json({ error: "unauthorized" }, 401);
          expect(url.searchParams.get("$filter")).toContain("device.example.test");
          return json({ value: [{
            id: "machine-1", computerDnsName: "device.example.test", healthStatus: "Active",
            riskScore: "Low", lastSeen: new Date().toISOString(),
          }] });
        }
        return json({ error: "not_found" }, 404);
      },
    });
    oidcFixtureServers.push(server);
    const base = `http://127.0.0.1:${server.port}`;
    const endpoints = { authorityBaseUrl: base, graphBaseUrl: base, defenderBaseUrl: base };

    const [intune, defender] = await Promise.all([
      checkIntuneCompliance(microsoftConfig, endpoints),
      checkDefenderEndpoint(microsoftConfig, endpoints),
    ]);

    expect(intune).toMatchObject({ id: "mdm-intune", configured: true, required: true, ok: true });
    expect(defender).toMatchObject({ id: "edr-defender", configured: true, required: true, ok: true });
    expect(observed).toContain("POST /aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/oauth2/v2.0/token");
    expect(observed).toContain("GET /v1.0/deviceManagement/managedDevices");
    expect(observed).toContain("GET /api/machines");
  });

  test("requires exact Intune device match, compliant state, and recent sync", async () => {
    process.env.MS_GRAPH_SECRET = "not-a-real-secret";
    process.env.INTUNE_DEVICE_ID = "device-123";
    installFetch(url => {
      if (url.pathname.endsWith("/token")) return json({ access_token: "graph-token" });
      return json({ value: [{ id: "managed-1", azureADDeviceId: "device-123", complianceState: "compliant", lastSyncDateTime: new Date().toISOString() }] });
    });
    const result = await checkIntuneCompliance(microsoftConfig);
    expect(result).toMatchObject({ id: "mdm-intune", configured: true, required: true, ok: true });
  });

  test("blocks stale or non-compliant Intune devices", async () => {
    process.env.MS_GRAPH_SECRET = "not-a-real-secret";
    process.env.INTUNE_DEVICE_ID = "device-123";
    installFetch(url => url.pathname.endsWith("/token")
      ? json({ access_token: "graph-token" })
      : json({ value: [{ id: "managed-1", azureADDeviceId: "device-123", complianceState: "noncompliant", lastSyncDateTime: "2020-01-01T00:00:00Z" }] }));
    const result = await checkIntuneCompliance(microsoftConfig);
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("not compliant");
  });

  test("requires an active Defender sensor, approved risk, and recent telemetry", async () => {
    process.env.MS_GRAPH_SECRET = "not-a-real-secret";
    process.env.NAKATA_ENTERPRISE_DEVICE_NAME = "device.example.test";
    installFetch(url => url.pathname.endsWith("/token")
      ? json({ access_token: "defender-token" })
      : json({ value: [{ id: "machine-1", computerDnsName: "device.example.test", healthStatus: "Active", riskScore: "Low", lastSeen: new Date().toISOString() }] }));
    const result = await checkDefenderEndpoint(microsoftConfig);
    expect(result).toMatchObject({ id: "edr-defender", configured: true, required: true, ok: true });
  });

  test("blocks inactive Defender sensors or unapproved risk scores", async () => {
    process.env.MS_GRAPH_SECRET = "not-a-real-secret";
    process.env.NAKATA_ENTERPRISE_DEVICE_NAME = "device.example.test";
    installFetch(url => url.pathname.endsWith("/token")
      ? json({ access_token: "defender-token" })
      : json({ value: [{ id: "machine-1", computerDnsName: "device.example.test", healthStatus: "Active", riskScore: "High", lastSeen: new Date().toISOString() }] }));
    const result = await checkDefenderEndpoint(microsoftConfig);
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("not allowed");
  });
});

describe("Inbound SCIM provisioning service health", () => {
  test("requires a live authenticated SCIM 2.0 service and readable private store", async () => {
    const token = "scim-provisioning-health-token-over-32-bytes";
    process.env.SCIM_SERVICE_TOKEN = token;
    const storeDir = mkdtempSync(join(tmpdir(), "nakata-scim-health-"));
    tempDirs.push(storeDir);
    const storePath = join(storeDir, "provisioning.json");
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: createEnterpriseScimHandler({ token, storePath }),
    });
    try {
      managedConfig({
        version: 1,
        scimProvisioning: {
          enabled: true, required: true, tokenEnv: "SCIM_SERVICE_TOKEN",
          bindHost: "127.0.0.1", port: server.port, dataFile: storePath,
        },
      });
      const config = loadEnterpriseIntegrationConfig();
      const result = await checkEnterpriseScimProvisioningService(config, true);
      expect(result).toMatchObject({ id: "scim-provisioning", configured: true, required: true, ok: true });
      expect(result.detail).toContain("authenticated");
    } finally {
      server.stop(true);
    }
  });

  test("fails closed when the SCIM provisioning token is missing or too short", async () => {
    managedConfig({
      version: 1,
      scimProvisioning: { enabled: true, required: true, tokenEnv: "SCIM_SERVICE_TOKEN", bindHost: "127.0.0.1", port: 8768 },
    });
    delete process.env.SCIM_SERVICE_TOKEN;
    const result = await checkEnterpriseScimProvisioningService(loadEnterpriseIntegrationConfig(), true);
    expect(result).toMatchObject({ id: "scim-provisioning", configured: true, required: true, ok: false });
    expect(result.detail).toContain("missing or shorter than 32 bytes");
  });
});

describe("SCIM and SIEM connectors", () => {
  test("allows only an active, unique SCIM provisioned identity", async () => {
    process.env.SCIM_TEST_TOKEN = "not-a-real-token";
    const config: EnterpriseIntegrationConfig = { version: 1, scim: { baseUrl: "https://directory.example.test/scim/v2", tokenEnv: "SCIM_TEST_TOKEN", required: true } };
    installFetch(url => {
      expect(url.pathname).toBe("/scim/v2/Users");
      expect(url.searchParams.get("filter")).toContain('userName eq "employee@example.test"');
      return json({ Resources: [{ id: "user-1", userName: "employee@example.test", active: true }] });
    });
    const result = await checkScimProvisioning("employee@example.test", config);
    expect(result).toMatchObject({ id: "directory-scim", ok: true, required: true });
  });

  test("rejects deprovisioned SCIM identities", async () => {
    process.env.SCIM_TEST_TOKEN = "not-a-real-token";
    const config: EnterpriseIntegrationConfig = { version: 1, scim: { baseUrl: "https://directory.example.test/scim/v2", tokenEnv: "SCIM_TEST_TOKEN", required: true } };
    installFetch(() => json({ Resources: [{ id: "user-1", active: false }] }));
    const result = await checkScimProvisioning("employee@example.test", config);
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("inactive");
  });

  test("delivers an authenticated Splunk HEC event to a real loopback HTTP receiver", async () => {
    process.env.NAKATA_ENTERPRISE_ALLOW_LOOPBACK_HTTP_TESTS = "1";
    process.env.SIEM_TEST_TOKEN = "splunk-loopback-test-token";
    let receivedAuthorization = "";
    let receivedIdempotencyKey = "";
    let receivedBody: Record<string, unknown> | null = null;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (request.method !== "POST" || new URL(request.url).pathname !== "/services/collector/event") {
          return json({ text: "Not found", code: 404 }, 404);
        }
        receivedAuthorization = request.headers.get("authorization") ?? "";
        receivedIdempotencyKey = request.headers.get("idempotency-key") ?? "";
        receivedBody = await request.json() as Record<string, unknown>;
        return json({ text: "Success", code: 0 });
      },
    });
    oidcFixtureServers.push(server);
    managedConfig({ version: 1, siem: {
      kind: "splunk-hec",
      endpoint: `http://127.0.0.1:${server.port}/services/collector/event`,
      tokenEnv: "SIEM_TEST_TOKEN",
      required: true,
    } });

    await sendEnterpriseAuditEvent({
      action: "enterprise.loopback.delivery",
      outcome: "success",
      actor: "employee@example.test",
      attributes: { connector: "splunk-hec", fixture: true },
    });

    expect(receivedAuthorization).toBe("Splunk splunk-loopback-test-token");
    expect(receivedIdempotencyKey.length).toBeGreaterThan(20);
    expect(receivedBody).toMatchObject({
      source: "nakata-enterprise-security",
      sourcetype: "_json",
      event: { action: "enterprise.loopback.delivery", outcome: "success", actor: "employee@example.test" },
    });
    expect(getEnterpriseSiemQueueStatus(loadEnterpriseIntegrationConfig()!).pending).toBe(0);
  });

  test("retries a failed real loopback HEC request and acknowledges only after recovery", async () => {
    process.env.NAKATA_ENTERPRISE_ALLOW_LOOPBACK_HTTP_TESTS = "1";
    process.env.SIEM_TEST_TOKEN = "splunk-loopback-retry-token";
    let requests = 0;
    let successfulEventId = "";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        requests += 1;
        if (request.method !== "POST" || new URL(request.url).pathname !== "/services/collector/event") {
          return json({ text: "Not found", code: 404 }, 404);
        }
        if (requests === 1) return json({ text: "Temporary receiver outage", code: 9 }, 503);
        successfulEventId = request.headers.get("idempotency-key") ?? "";
        return json({ text: "Success", code: 0 });
      },
    });
    oidcFixtureServers.push(server);
    managedConfig({ version: 1, siem: {
      kind: "splunk-hec",
      endpoint: `http://127.0.0.1:${server.port}/services/collector/event`,
      tokenEnv: "SIEM_TEST_TOKEN",
      required: true,
    } });

    await expect(sendEnterpriseAuditEvent({ action: "enterprise.loopback.retry", outcome: "info" })).rejects.toThrow("HTTP 503");
    expect(getEnterpriseSiemQueueStatus(loadEnterpriseIntegrationConfig()!).pending).toBe(1);
    await Bun.sleep(2_100);
    const flushed = await flushEnterpriseAuditQueue();

    expect(flushed).toMatchObject({ delivered: 1, failed: 0, pending: 0 });
    expect(requests).toBe(2);
    expect(successfulEventId.length).toBeGreaterThan(20);
  });

  test("keeps loopback HTTP provider fixtures disabled outside explicit test mode", () => {
    delete process.env.NAKATA_ENTERPRISE_ALLOW_LOOPBACK_HTTP_TESTS;
    managedConfig({ version: 1, siem: {
      kind: "splunk-hec", endpoint: "http://127.0.0.1:8088/services/collector/event", tokenEnv: "SIEM_TEST_TOKEN",
    } });
    expect(() => loadEnterpriseIntegrationConfig()).toThrow("loopback HTTP requires NAKATA_ENTERPRISE_ALLOW_LOOPBACK_HTTP_TESTS=1");
  });

  test("rejects plain HTTP SIEM destinations outside IP-literal loopback", () => {
    process.env.NAKATA_ENTERPRISE_ALLOW_LOOPBACK_HTTP_TESTS = "1";
    managedConfig({ version: 1, siem: {
      kind: "splunk-hec", endpoint: "http://splunk.example.test/services/collector/event", tokenEnv: "SIEM_TEST_TOKEN",
    } });
    expect(() => loadEnterpriseIntegrationConfig()).toThrow("loopback HTTP requires NAKATA_ENTERPRISE_ALLOW_LOOPBACK_HTTP_TESTS=1");
  });

  test("treats a Splunk HTTP 200 with an HEC error acknowledgement as a delivery failure", async () => {
    process.env.SIEM_TEST_TOKEN = "splunk-test-token";
    managedConfig({ version: 1, siem: { kind: "splunk-hec", endpoint: "https://splunk.example.test/services/collector/event", tokenEnv: "SIEM_TEST_TOKEN" } });
    installFetch(() => json({ text: "Invalid token", code: 4 }));
    await expect(sendEnterpriseAuditEvent({ action: "tool.execution", outcome: "success" })).rejects.toThrow("Splunk HEC rejected");
    expect(getEnterpriseSiemQueueStatus(loadEnterpriseIntegrationConfig()!).pending).toBe(1);
  });

  test("retries a durably queued event after an outage and clears it only after HEC acknowledgement", async () => {
    process.env.SIEM_TEST_TOKEN = "splunk-test-token";
    managedConfig({ version: 1, siem: { kind: "splunk-hec", endpoint: "https://splunk.example.test/services/collector/event", tokenEnv: "SIEM_TEST_TOKEN", required: true } });
    let attempts = 0;
    let deliveredIdempotencyKey = "";
    installFetch((_url, init) => {
      attempts += 1;
      deliveredIdempotencyKey = new Headers(init?.headers).get("idempotency-key") ?? "";
      if (attempts === 1) throw new Error("temporary SIEM network outage");
      return json({ text: "Success", code: 0 });
    });
    await expect(sendEnterpriseAuditEvent({ action: "tool.retry", outcome: "info" })).rejects.toThrow("temporary SIEM network outage");
    expect(getEnterpriseSiemQueueStatus(loadEnterpriseIntegrationConfig()!).pending).toBe(1);
    await Bun.sleep(2_100);
    const flushed = await flushEnterpriseAuditQueue();
    expect(flushed).toMatchObject({ delivered: 1, failed: 0, pending: 0 });
    expect(deliveredIdempotencyKey.length).toBeGreaterThan(20);
    expect(attempts).toBe(2);
  });

  test("blocks mandatory tool attempts while an older SIEM backlog remains, even if the new event is accepted", async () => {
    process.env.SIEM_TEST_TOKEN = "splunk-test-token";
    process.env.NAKATA_ENTERPRISE_INTEGRATIONS_REQUIRED = "1";
    managedConfig({
      version: 1,
      egress: { required: true, proxyUrl: "https://proxy.example.test:8443" },
      siem: { kind: "splunk-hec", endpoint: "https://splunk.example.test/services/collector/event", tokenEnv: "SIEM_TEST_TOKEN", required: false },
    });
    const config = loadEnterpriseIntegrationConfig()!;
    const olderEvent = enqueueEnterpriseSiemEvent(config, { action: "older.failed.audit", outcome: "info" });
    const claim = claimEnterpriseSiemEvent(config, olderEvent)!;
    failEnterpriseSiemEvent(config, olderEvent, claim.leaseId!, new Error("old event waiting for retry"));

    let networkAttempts = 0;
    installFetch(() => {
      networkAttempts += 1;
      return json({ text: "Success", code: 0 });
    });
    await expect(sendEnterpriseAuditEvent({ action: "new.tool.attempt", outcome: "info" })).rejects.toThrow("backlog remains");
    expect(networkAttempts).toBe(1);
    expect(getEnterpriseSiemQueueStatus(config).pending).toBe(1);

    await Bun.sleep(2_100);
    const drained = await flushEnterpriseAuditQueue();
    expect(drained).toMatchObject({ delivered: 1, failed: 0, pending: 0 });
  });

  test("sends metadata-only Splunk HEC events, never raw tool or prompt content", async () => {
    process.env.SIEM_TEST_TOKEN = "splunk-test-token";
    managedConfig({ version: 1, siem: { kind: "splunk-hec", endpoint: "https://splunk.example.test/services/collector/event", tokenEnv: "SIEM_TEST_TOKEN", required: true } });
    let capturedBody = "";
    let capturedAuth = "";
    let capturedIdempotencyKey = "";
    installFetch((_url, init) => {
      capturedBody = String(init?.body ?? "");
      capturedAuth = new Headers(init?.headers).get("authorization") ?? "";
      capturedIdempotencyKey = new Headers(init?.headers).get("idempotency-key") ?? "";
      return json({ text: "Success", code: 0 });
    });
    await sendEnterpriseAuditEvent({
      action: "tool.execution",
      outcome: "success",
      actor: "employee@example.test",
      attributes: { tool: "WebFetch" },
    });
    expect(capturedAuth).toBe("Splunk splunk-test-token");
    expect(capturedBody).toContain("tool.execution");
    expect(capturedBody).not.toContain("rawPrompt");
    expect(capturedBody).not.toContain("COMPANY CONFIDENTIAL");
    expect(capturedBody).toContain("eventId");
    expect(capturedIdempotencyKey.length).toBeGreaterThan(20);
    expect(getEnterpriseSiemQueueStatus(loadEnterpriseIntegrationConfig()!).pending).toBe(0);
  });
});

describe("OIDC ID token verification", () => {
  const issuer = "https://login.example.test/tenant/v2.0";
  const identityConfig: EnterpriseIntegrationConfig = {
    version: 1,
    identity: {
      kind: "oidc", required: true, issuer, clientId: "nakata-enterprise-client",
      redirectUri: "http://127.0.0.1:8765/callback", allowedTenants: ["tenant-1"],
      allowedGroups: ["security-admins"], allowedEmailDomains: ["example.test"], requiredAmr: ["mfa"],
    },
  };
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "test-key-1", use: "sig", alg: "RS256" };

  function signedToken(overrides: Record<string, unknown> = {}, badSignature = false): string {
    const now = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "test-key-1" })).toString("base64url");
    const payload = Buffer.from(JSON.stringify({
      iss: issuer, aud: "nakata-enterprise-client", sub: "subject-123",
      exp: now + 600, iat: now, nonce: "expected-nonce-value-123456",
      tid: "tenant-1", groups: ["security-admins"], email: "employee@example.test",
      amr: ["pwd", "mfa"], name: "Enterprise User", ...overrides,
    })).toString("base64url");
    const input = header + "." + payload;
    const sig = sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url");
    return input + "." + (badSignature ? Buffer.from("invalid").toString("base64url") : sig);
  }

  function mockDiscovery(): void {
    installFetch(url => {
      if (url.pathname.endsWith("/.well-known/openid-configuration")) {
        return json({
          issuer,
          authorization_endpoint: "https://login.example.test/tenant/oauth2/authorize",
          token_endpoint: "https://login.example.test/tenant/oauth2/token",
          jwks_uri: "https://login.example.test/tenant/discovery/keys",
        });
      }
      if (url.pathname.endsWith("/discovery/keys")) return json({ keys: [jwk] });
      return json({}, 404);
    });
  }

  test("accepts a valid RS256 token with nonce, tenant, group, domain, and MFA proof", async () => {
    mockDiscovery();
    const claims = await verifyEnterpriseIdToken(signedToken(), identityConfig, "expected-nonce-value-123456");
    expect(claims.sub).toBe("subject-123");
    expect(claims.email).toBe("employee@example.test");
  });

  test("verifies discovery, JWKS and RS256 claims through a real loopback HTTP issuer", async () => {
    let issuer = "";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/tenant/.well-known/openid-configuration") {
          return json({
            issuer,
            authorization_endpoint: issuer + "/authorize",
            token_endpoint: issuer + "/token",
            jwks_uri: issuer + "/keys",
          });
        }
        if (url.pathname === "/tenant/keys") return json({ keys: [jwk] });
        return json({ error: "not_found" }, 404);
      },
    });
    oidcFixtureServers.push(server);
    issuer = `http://127.0.0.1:${server.port}/tenant`;
    const localConfig: EnterpriseIntegrationConfig = {
      ...identityConfig,
      identity: { ...identityConfig.identity!, issuer },
    };
    const claims = await verifyEnterpriseIdToken(
      signedToken({ iss: issuer }),
      localConfig,
      "expected-nonce-value-123456",
    );
    expect(claims.sub).toBe("subject-123");
    expect(claims.iss).toBe(issuer);
  });

  test("rejects invalid signatures and unexpected nonce values", async () => {
    mockDiscovery();
    await expect(verifyEnterpriseIdToken(signedToken({}, true), identityConfig)).rejects.toThrow("signature verification failed");
    await expect(verifyEnterpriseIdToken(signedToken(), identityConfig, "wrong-nonce-value-123456")).rejects.toThrow("nonce validation failed");
  });

  test("rejects unapproved group, tenant, domain, or missing MFA claims", async () => {
    mockDiscovery();
    await expect(verifyEnterpriseIdToken(signedToken({ groups: ["other-group"] }), identityConfig)).rejects.toThrow("approved enterprise group");
    await expect(verifyEnterpriseIdToken(signedToken({ tid: "other-tenant" }), identityConfig)).rejects.toThrow("tenant allowlist");
    await expect(verifyEnterpriseIdToken(signedToken({ email: "employee@evil.test" }), identityConfig)).rejects.toThrow("email domain");
    await expect(verifyEnterpriseIdToken(signedToken({ amr: ["pwd"] }), identityConfig)).rejects.toThrow("MFA");
  });
});
