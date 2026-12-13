import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkEnterpriseScimUserProvisioning,
  createEnterpriseScimHandler,
  type EnterpriseScimServiceOptions,
} from "./enterprise-scim-service.ts";
import type { EnterpriseIntegrationConfig } from "./enterprise-integrations.ts";

const TOKEN = "scim-test-token-that-is-at-least-32-bytes-long";
const BASE = "/scim/v2";
const PATCH_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:PatchOp";
const servers: Array<ReturnType<typeof Bun.serve>> = [];
const directories: string[] = [];

function fixture(overrides: Partial<EnterpriseScimServiceOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "nakata-scim-test-"));
  directories.push(dir);
  const options: EnterpriseScimServiceOptions = { token: TOKEN, storePath: join(dir, "provisioning.json"), ...overrides };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: createEnterpriseScimHandler(options) });
  servers.push(server);
  const config: EnterpriseIntegrationConfig = {
    version: 1,
    scimProvisioning: { enabled: true, required: true, tokenEnv: "SCIM_TEST_TOKEN", bindHost: "127.0.0.1", port: server.port!, dataFile: options.storePath },
  };
  return { ...options, server, baseUrl: "http://127.0.0.1:" + server.port + BASE, config };
}
async function call(
  baseUrl: string,
  path: string,
  method = "GET",
  body?: unknown,
  extraHeaders: Record<string, string> = {},
  token = TOKEN,
): Promise<{ response: Response; body: any }> {
  if (body && typeof body === "object" && !Array.isArray(body) && !("schemas" in body) &&
      (method === "POST" || method === "PUT")) {
    const schema = path.startsWith("/Users") ? "urn:ietf:params:scim:schemas:core:2.0:User" :
      path.startsWith("/Groups") ? "urn:ietf:params:scim:schemas:core:2.0:Group" : undefined;
    if (schema) (body as Record<string, unknown>).schemas = [schema];
  }
  const response = await fetch(baseUrl + path, {
    method,
    headers: {
      ...(token ? { authorization: "Bearer " + token } : {}),
      ...(body !== undefined ? { "content-type": "application/scim+json" } : {}),
      ...extraHeaders,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const raw = await response.text();
  let parsed: any = null;
  if (raw) {
    try { parsed = JSON.parse(raw); } catch { parsed = raw; }
  }
  return { response, body: parsed };
}
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Nakata inbound SCIM 2.0 service", () => {
  test("requires a high-entropy bearer token and never accepts unauthenticated requests", async () => {
    expect(() => createEnterpriseScimHandler({ token: "short", storePath: "/tmp/scim-short.json" })).toThrow("at least 32 bytes");
    const fx = fixture();
    const missing = await call(fx.baseUrl, "/ServiceProviderConfig", "GET", undefined, {}, "");
    expect(missing.response.status).toBe(401);
    expect(missing.response.headers.get("www-authenticate")).toContain("Bearer");
    const wrong = await call(fx.baseUrl, "/ServiceProviderConfig", "GET", undefined, {}, "x".repeat(TOKEN.length));
    expect(wrong.response.status).toBe(401);
    const correct = await call(fx.baseUrl, "/ServiceProviderConfig");
    expect(correct.response.status).toBe(200);
    expect(correct.body.schemas).toContain("urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig");
    expect(correct.body.patch.supported).toBe(true);
    expect(correct.body.bulk).toEqual({ supported: false, maxOperations: 0, maxPayloadSize: 0 });
    expect(correct.body.filter.supported).toBe(true);
  });

  test("does not advertise SCIM Bulk and rejects nested Group membership", async () => {
    const fx = fixture();
    const bulk = await call(fx.baseUrl, "/Bulk", "POST", { Operations: [] });
    expect(bulk.response.status).toBe(404);

    const nested = await call(fx.baseUrl, "/Groups", "POST", {
      displayName: "Parent",
      members: [{ value: "another-group-id", type: "Group" }],
    });
    expect(nested.response.status).toBe(400);
    expect(nested.body.scimType).toBe("invalidValue");
    expect(nested.body.detail).toContain("nested Group members are not accepted");
  });

  test("requires the SCIM core User and PatchOp schemas on lifecycle requests", async () => {
    const fx = fixture();
    const missingUserSchema = await fetch(fx.baseUrl + "/Users", {
      method: "POST",
      headers: { authorization: "Bearer " + TOKEN, "content-type": "application/scim+json" },
      body: JSON.stringify({ userName: "missing-schema@example.test" }),
    });
    expect(missingUserSchema.status).toBe(400);
    expect((await missingUserSchema.json()).scimType).toBe("invalidValue");

    const user = await call(fx.baseUrl, "/Users", "POST", { userName: "valid@example.test" });
    const missingPatchSchema = await fetch(fx.baseUrl + "/Users/" + user.body.id, {
      method: "PATCH",
      headers: { authorization: "Bearer " + TOKEN, "content-type": "application/scim+json" },
      body: JSON.stringify({ Operations: [{ op: "replace", path: "active", value: false }] }),
    });
    expect(missingPatchSchema.status).toBe(400);
    expect((await missingPatchSchema.json()).scimType).toBe("invalidValue");
  });

  test("creates, reads, filters, persists, and locally authorizes an active User", async () => {
    const fx = fixture();
    const created = await call(fx.baseUrl, "/Users", "POST", {
      schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
      externalId: "entra-object-100",
      userName: "employee@example.test",
      active: true,
      displayName: "Example Employee",
      name: { givenName: "Example", familyName: "Employee" },
      emails: [{ value: "employee@example.test", type: "work", primary: true }],
    });
    expect(created.response.status).toBe(201);
    expect(created.body.id).toBeTruthy();
    expect(created.body.meta.resourceType).toBe("User");
    expect(created.response.headers.get("location")).toContain("/Users/");
    expect(created.response.headers.get("etag")).toBe(created.body.meta.version);

    const item = await call(fx.baseUrl, "/Users/" + created.body.id);
    expect(item.response.status).toBe(200);
    expect(item.body.userName).toBe("employee@example.test");

    const filtered = await call(fx.baseUrl, '/Users?filter=userName%20eq%20"employee%40example.test"');
    expect(filtered.response.status).toBe(200);
    expect(filtered.body.totalResults).toBe(1);
    expect(filtered.body.Resources[0].id).toBe(created.body.id);

    const authz = checkEnterpriseScimUserProvisioning("employee@example.test", fx.config);
    expect(authz).toMatchObject({ ok: true, user: { id: created.body.id, active: true } });

    const secondHandler = createEnterpriseScimHandler({ token: TOKEN, storePath: fx.storePath });
    const restarted = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: secondHandler });
    servers.push(restarted);
    const afterRestart = await call("http://127.0.0.1:" + restarted.port + BASE, "/Users/" + created.body.id);
    expect(afterRestart.response.status).toBe(200);
    expect(afterRestart.body.userName).toBe("employee@example.test");
  });

  test("supports PUT replacement and PATCH deactivation with immediate local access denial", async () => {
    const fx = fixture();
    const created = await call(fx.baseUrl, "/Users", "POST", { userName: "leaver@example.test", active: true, displayName: "Leaver" });
    const id = created.body.id as string;
    const oldEtag = created.body.meta.version as string;

    const patched = await call(fx.baseUrl, "/Users/" + id, "PATCH", {
      schemas: [PATCH_SCHEMA],
      Operations: [{ op: "replace", path: "active", value: false }],
    }, { "if-match": oldEtag });
    expect(patched.response.status).toBe(200);
    expect(patched.body.active).toBe(false);
    expect(patched.body.meta.version).not.toBe(oldEtag);
    expect(checkEnterpriseScimUserProvisioning("leaver@example.test", fx.config).ok).toBe(false);

    const deniedStale = await call(fx.baseUrl, "/Users/" + id, "PATCH", {
      schemas: [PATCH_SCHEMA], Operations: [{ op: "replace", path: "displayName", value: "Stale write" }],
    }, { "if-match": oldEtag });
    expect(deniedStale.response.status).toBe(412);

    const replaced = await call(fx.baseUrl, "/Users/" + id, "PUT", {
      userName: "leaver@example.test",
      active: true,
      displayName: "Reactivated",
      emails: [{ value: "leaver@example.test", type: "work" }],
    }, { "if-match": patched.body.meta.version });
    expect(replaced.response.status).toBe(200);
    expect(replaced.body.displayName).toBe("Reactivated");
    expect(checkEnterpriseScimUserProvisioning("leaver@example.test", fx.config).ok).toBe(true);
  });

  test("supports SCIM filtered email sub-attribute PATCH operations used by common IdP provisioners", async () => {
    const fx = fixture();
    const user = await call(fx.baseUrl, "/Users", "POST", {
      userName: "emails@example.test",
      emails: [
        { value: "old-work@example.test", type: "work", primary: true },
        { value: "home@example.test", type: "home" },
      ],
    });
    const id = user.body.id as string;
    const changed = await call(fx.baseUrl, "/Users/" + id, "PATCH", {
      schemas: [PATCH_SCHEMA],
      Operations: [{ op: "replace", path: 'emails[type eq "work"].value', value: "new-work@example.test" }],
    });
    expect(changed.response.status).toBe(200);
    expect(changed.body.emails).toContainEqual(expect.objectContaining({ value: "new-work@example.test", type: "work" }));
    expect(changed.body.emails).toContainEqual(expect.objectContaining({ value: "home@example.test", type: "home" }));

    const removed = await call(fx.baseUrl, "/Users/" + id, "PATCH", {
      schemas: [PATCH_SCHEMA],
      Operations: [{ op: "remove", path: 'emails[type eq "home"]' }],
    });
    expect(removed.response.status).toBe(200);
    expect(removed.body.emails).toHaveLength(1);

    const added = await call(fx.baseUrl, "/Users/" + id, "PATCH", {
      schemas: [PATCH_SCHEMA],
      Operations: [{ op: "add", path: 'emails[type eq "other"].value', value: "other@example.test" }],
    });
    expect(added.response.status).toBe(200);
    expect(added.body.emails).toContainEqual(expect.objectContaining({ value: "other@example.test", type: "other" }));
  });

  test("enforces unique userName values case-insensitively and returns SCIM uniqueness errors", async () => {
    const fx = fixture();
    const first = await call(fx.baseUrl, "/Users", "POST", { userName: "Admin@example.test" });
    expect(first.response.status).toBe(201);
    const duplicate = await call(fx.baseUrl, "/Users", "POST", { userName: "admin@EXAMPLE.test" });
    expect(duplicate.response.status).toBe(409);
    expect(duplicate.body.schemas).toContain("urn:ietf:params:scim:api:messages:2.0:Error");
    expect(duplicate.body.scimType).toBe("uniqueness");
  });

  test("provisions Groups, adds/removes memberships, and reflects group references on Users", async () => {
    const fx = fixture();
    const user = await call(fx.baseUrl, "/Users", "POST", { userName: "member@example.test", displayName: "Member" });
    const group = await call(fx.baseUrl, "/Groups", "POST", { displayName: "Engineering", members: [] });
    expect(group.response.status).toBe(201);

    const added = await call(fx.baseUrl, "/Groups/" + group.body.id, "PATCH", {
      schemas: [PATCH_SCHEMA],
      Operations: [{ op: "add", path: "members", value: [{ value: user.body.id }] }],
    });
    expect(added.response.status).toBe(200);
    expect(added.body.members).toHaveLength(1);
    expect(added.body.members[0].value).toBe(user.body.id);

    const userWithGroup = await call(fx.baseUrl, "/Users/" + user.body.id);
    expect(userWithGroup.body.groups).toHaveLength(1);
    expect(userWithGroup.body.groups[0].display).toBe("Engineering");

    const removed = await call(fx.baseUrl, "/Groups/" + group.body.id, "PATCH", {
      schemas: [PATCH_SCHEMA],
      Operations: [{ op: "remove", path: 'members[value eq "' + user.body.id + '"]' }],
    });
    expect(removed.response.status).toBe(200);
    expect(removed.body.members).toHaveLength(0);
    const userAfterRemoval = await call(fx.baseUrl, "/Users/" + user.body.id);
    expect(userAfterRemoval.body.groups).toHaveLength(0);
  });

  test("rejects group members that do not reference a provisioned User", async () => {
    const fx = fixture();
    const result = await call(fx.baseUrl, "/Groups", "POST", { displayName: "Ghosts", members: [{ value: "unknown-user-id" }] });
    expect(result.response.status).toBe(400);
    expect(result.body.scimType).toBe("invalidValue");
  });

  test("deletes users and groups and removes orphaned group membership", async () => {
    const fx = fixture();
    const user = await call(fx.baseUrl, "/Users", "POST", { userName: "remove@example.test" });
    const group = await call(fx.baseUrl, "/Groups", "POST", { displayName: "Ops", members: [{ value: user.body.id }] });
    const deletedUser = await call(fx.baseUrl, "/Users/" + user.body.id, "DELETE");
    expect(deletedUser.response.status).toBe(204);
    const groupAfterUserDelete = await call(fx.baseUrl, "/Groups/" + group.body.id);
    expect(groupAfterUserDelete.body.members).toHaveLength(0);
    const missingUser = await call(fx.baseUrl, "/Users/" + user.body.id);
    expect(missingUser.response.status).toBe(404);
    const deletedGroup = await call(fx.baseUrl, "/Groups/" + group.body.id, "DELETE");
    expect(deletedGroup.response.status).toBe(204);
    expect((await call(fx.baseUrl, "/Groups/" + group.body.id)).response.status).toBe(404);
  });

  test("supports pagination and simple eq filters while rejecting unsupported SCIM filters", async () => {
    const fx = fixture();
    await call(fx.baseUrl, "/Users", "POST", { userName: "one@example.test" });
    await call(fx.baseUrl, "/Users", "POST", { userName: "two@example.test" });
    const page = await call(fx.baseUrl, "/Users?startIndex=2&count=1");
    expect(page.body.totalResults).toBe(2);
    expect(page.body.startIndex).toBe(2);
    expect(page.body.itemsPerPage).toBe(1);
    const unsupported = await call(fx.baseUrl, '/Users?filter=userName%20sw%20"one"');
    expect(unsupported.response.status).toBe(400);
    expect(unsupported.body.scimType).toBe("invalidFilter");
  });

  test("implements Group uniqueness and deprovisioning by active=false", async () => {
    const fx = fixture();
    const group = await call(fx.baseUrl, "/Groups", "POST", { displayName: "Security" });
    expect(group.response.status).toBe(201);
    const duplicate = await call(fx.baseUrl, "/Groups", "POST", { displayName: "security" });
    expect(duplicate.response.status).toBe(409);
    const user = await call(fx.baseUrl, "/Users", "POST", { userName: "suspended@example.test" });
    const suspended = await call(fx.baseUrl, "/Users/" + user.body.id, "PATCH", {
      schemas: [PATCH_SCHEMA], Operations: [{ op: "replace", path: "active", value: false }],
    });
    expect(suspended.body.active).toBe(false);
    expect((await call(fx.baseUrl, '/Users?filter=active%20eq%20true')).body.totalResults).toBe(0);
  });

  test("rejects browser-origin requests, wrong content type, and malformed JSON", async () => {
    const fx = fixture();
    const origin = await call(fx.baseUrl, "/Users", "GET", undefined, { origin: "https://evil.example" });
    expect(origin.response.status).toBe(403);

    const wrongType = await fetch(fx.baseUrl + "/Users", { method: "POST", headers: { authorization: "Bearer " + TOKEN, "content-type": "text/plain" }, body: "{}" });
    expect(wrongType.status).toBe(415);

    const malformed = await fetch(fx.baseUrl + "/Users", { method: "POST", headers: { authorization: "Bearer " + TOKEN, "content-type": "application/scim+json" }, body: "{" });
    expect(malformed.status).toBe(400);
    expect((await malformed.json()).scimType).toBe("invalidSyntax");
  });

  test("refuses a symlinked or non-private provisioning store", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nakata-scim-security-"));
    directories.push(dir);
    const outside = join(dir, "outside.json");
    writeFileSync(outside, JSON.stringify({ version: 1, revision: 0, users: [], groups: [] }), { mode: 0o600 });
    const link = join(dir, "linked.json");
    symlinkSync(outside, link);
    const symlinkHandler = createEnterpriseScimHandler({ token: TOKEN, storePath: link });
    const symlinkServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: symlinkHandler });
    servers.push(symlinkServer);
    const symlinkResult = await call("http://127.0.0.1:" + symlinkServer.port + BASE, "/Users", "GET");
    expect(symlinkResult.response.status).toBe(500);
    expect(symlinkResult.body.detail).toBe("Internal SCIM server error.");

    const privateStore = join(dir, "private.json");
    writeFileSync(privateStore, JSON.stringify({ version: 1, revision: 0, users: [], groups: [] }), { mode: 0o600 });
    chmodSync(privateStore, 0o644);
    const modeHandler = createEnterpriseScimHandler({ token: TOKEN, storePath: privateStore });
    const modeServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: modeHandler });
    servers.push(modeServer);
    const modeResult = await call("http://127.0.0.1:" + modeServer.port + BASE, "/Users", "GET");
    expect(modeResult.response.status).toBe(500);
    expect(modeResult.body.detail).toBe("Internal SCIM server error.");
  });
});
