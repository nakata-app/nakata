import { timingSafeEqual, randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import {
  constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, closeSync,
  readFileSync, 
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, } from "node:path";
import { atomicWriteFile } from "../utils/atomic-write.ts";
import { withDirLock } from "../utils/dir-lock.ts";
import type { EnterpriseIntegrationConfig, IntegrationCheck } from "./enterprise-integrations.ts";

const USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";
const GROUP_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:Group";
const PATCH_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:PatchOp";
const ERROR_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:Error";
const LIST_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:ListResponse";
const SERVICE_CONFIG_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig";
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_STORE_BYTES = 32 * 1024 * 1024;
const MAX_PAGE_SIZE = 200;

type JsonObject = Record<string, unknown>;
type ScimMeta = { resourceType: "User" | "Group"; created: string; lastModified: string; version: string };
type ScimEmail = { value: string; type?: string; primary?: boolean; display?: string };
type ScimName = { formatted?: string; familyName?: string; givenName?: string; middleName?: string; honorificPrefix?: string; honorificSuffix?: string };
type ScimUser = {
  id: string; externalId?: string; userName: string; active: boolean; displayName?: string;
  name?: ScimName; emails?: ScimEmail[]; title?: string; userType?: string;
  preferredLanguage?: string; locale?: string; timezone?: string; meta: ScimMeta;
};
type ScimMember = { value: string; type?: "User"; display?: string };
type ScimGroup = { id: string; externalId?: string; displayName: string; members: ScimMember[]; meta: ScimMeta };
type ScimState = { version: 1; revision: number; users: ScimUser[]; groups: ScimGroup[] };

export interface EnterpriseScimServiceOptions {
  token: string;
  storePath: string;
  basePath?: string;
}
export interface EnterpriseScimServerOptions extends EnterpriseScimServiceOptions {
  hostname: "127.0.0.1" | "::1";
  port: number;
}
export interface EnterpriseScimUserCheck {
  ok: boolean;
  detail: string;
  user?: { id: string; userName: string; active: boolean; groups: string[] };
}

function record(value: unknown, field: string): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ScimFault(400, "invalidValue", field + " must be an object.");
  return value as JsonObject;
}
function boundedText(value: unknown, field: string, max = 256): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new ScimFault(400, "invalidValue", field + " must be a non-empty string no longer than " + max + " characters.");
  }
  return value.trim();
}
function optionalText(value: unknown, field: string, max = 256): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.length > max || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new ScimFault(400, "invalidValue", field + " must be a string no longer than " + max + " characters.");
  }
  const clean = value.trim();
  return clean || undefined;
}
function emptyState(): ScimState { return { version: 1, revision: 0, users: [], groups: [] }; }
function safeDirectory(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("SCIM store directory must be a real directory, not a symlink.");
  if ((stat.mode & 0o077) !== 0) throw new Error("SCIM store directory permissions must be 0700.");
  if (typeof process.getuid === "function" && stat.uid !== process.getuid() && stat.uid !== 0) {
    throw new Error("SCIM store directory must be owned by the service account or root.");
  }
}
function validateStorePath(path: string): string {
  if (!isAbsolute(path)) throw new Error("SCIM store path must be absolute.");
  return resolve(path);
}
function readState(pathInput: string): ScimState {
  const path = validateStorePath(pathInput);
  safeDirectory(dirname(path));
  if (!existsSync(path)) return emptyState();
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_STORE_BYTES || (stat.mode & 0o077) !== 0) {
      throw new Error("SCIM store must be a private regular file no larger than 32 MiB.");
    }
    if (typeof process.getuid === "function" && stat.uid !== process.getuid() && stat.uid !== 0) {
      throw new Error("SCIM store file must be owned by the service account or root.");
    }
    const raw = JSON.parse(readFileSync(fd, "utf8")) as unknown;
    const value = record(raw, "SCIM store");
    if (value.version !== 1 || !Number.isSafeInteger(value.revision) || !Array.isArray(value.users) || !Array.isArray(value.groups)) {
      throw new Error("SCIM store schema is invalid.");
    }
    if (value.users.length > 100_000 || value.groups.length > 20_000) throw new Error("SCIM store exceeds supported resource limits.");
    return value as ScimState;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("SCIM store")) throw error;
    throw new Error("SCIM store is corrupt, unreadable, or a symlink.");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
function writeState(pathInput: string, state: ScimState): void {
  const path = validateStorePath(pathInput);
  safeDirectory(dirname(path));
  if (existsSync(path)) {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("Refusing to replace an unsafe SCIM store path.");
  }
  atomicWriteFile(path, JSON.stringify(state, null, 2) + "\n");
}
function transact<T>(path: string, callback: (state: ScimState) => T): T {
  const resolved = validateStorePath(path);
  safeDirectory(dirname(resolved));
  return withDirLock(resolved + ".lock", () => {
    const state = readState(resolved);
    const result = callback(state);
    writeState(resolved, state);
    return result;
  }, 5_000);
}
function readSnapshot(path: string): ScimState { return readState(path); }

export function enterpriseScimStorePath(config: EnterpriseIntegrationConfig): string {
  const configured = config.scimProvisioning?.dataFile;
  return validateStorePath(configured ?? join(homedir(), ".nakata", "enterprise", "scim", "provisioning.json"));
}
export function enterpriseScimToken(config: EnterpriseIntegrationConfig, env: NodeJS.ProcessEnv = process.env): string {
  const name = config.scimProvisioning?.tokenEnv;
  const token = name ? env[name]?.trim() : undefined;
  if (!token || Buffer.byteLength(token) < 32) throw new Error("SCIM provisioning bearer token is missing or shorter than 32 bytes.");
  return token;
}
export async function checkEnterpriseScimProvisioningService(
  config: EnterpriseIntegrationConfig | null,
  globallyRequired = false,
): Promise<IntegrationCheck> {
  const service = config?.scimProvisioning;
  const required = globallyRequired || service?.required === true;
  if (!service?.enabled) {
    return { id: "scim-provisioning", configured: false, required, ok: !required, detail: "Inbound SCIM 2.0 provisioning service is not enabled." };
  }
  try {
    const token = enterpriseScimToken(config!);
    readSnapshot(enterpriseScimStorePath(config!));
    const reachable = await new Promise<boolean>((resolveProbe, rejectProbe) => {
      const req = httpRequest({
        hostname: service.bindHost,
        port: service.port,
        path: "/scim/v2/ServiceProviderConfig",
        method: "GET",
        headers: { authorization: "Bearer " + token, accept: "application/scim+json" },
        timeout: 2000,
      }, response => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          body += chunk;
          if (body.length > 64 * 1024) response.destroy(new Error("SCIM health response exceeded 64 KiB."));
        });
        response.on("end", () => {
          try {
            const parsed = JSON.parse(body) as { schemas?: unknown };
            resolveProbe(response.statusCode === 200 && Array.isArray(parsed.schemas) && parsed.schemas.includes(SERVICE_CONFIG_SCHEMA));
          } catch { resolveProbe(false); }
        });
      });
      req.on("timeout", () => req.destroy(new Error("SCIM provisioning service health check timed out.")));
      req.on("error", rejectProbe);
      req.end();
    });
    if (!reachable) throw new Error("SCIM provisioning service did not return a valid ServiceProviderConfig.");
    return { id: "scim-provisioning", configured: true, required, ok: true, detail: "Inbound SCIM 2.0 endpoint is reachable, authenticated, and its private store is readable.", checkedAt: new Date().toISOString() };
  } catch (error) {
    return { id: "scim-provisioning", configured: true, required, ok: false, detail: error instanceof Error ? error.message : "SCIM provisioning service check failed.", checkedAt: new Date().toISOString() };
  }
}

export function checkEnterpriseScimUserProvisioning(
  userName: string,
  config: EnterpriseIntegrationConfig | null,
): EnterpriseScimUserCheck {
  const service = config?.scimProvisioning;
  if (!service?.enabled) return { ok: false, detail: "Inbound SCIM provisioning service is not enabled." };
  try {
    const normalized = userName.trim().toLocaleLowerCase("en-US");
    const state = readSnapshot(enterpriseScimStorePath(config!));
    const matches = state.users.filter(user => user.userName.toLocaleLowerCase("en-US") === normalized);
    if (matches.length !== 1) return { ok: false, detail: "Expected exactly one locally provisioned SCIM user; found " + matches.length + "." };
    const user = matches[0]!;
    const groups = state.groups.filter(group => group.members.some(member => member.value === user.id)).map(group => group.displayName);
    if (!user.active) return { ok: false, detail: "SCIM user is inactive or deprovisioned." };
    return { ok: true, detail: "User is locally provisioned and active.", user: { id: user.id, userName: user.userName, active: user.active, groups } };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : "Local SCIM provisioning lookup failed." };
  }
}

class ScimFault extends Error {
  constructor(readonly status: number, readonly scimType: string | undefined, message: string) { super(message); }
}
function scimError(error: ScimFault): Response {
  const body: JsonObject = { schemas: [ERROR_SCHEMA], status: String(error.status), detail: error.message };
  if (error.scimType) body.scimType = error.scimType;
  return new Response(JSON.stringify(body), { status: error.status, headers: scimHeaders() });
}
function scimHeaders(extra: HeadersInit = {}): Headers {
  const headers = new Headers({
    "content-type": "application/scim+json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...Object.fromEntries(new Headers(extra).entries()),
  });
  return headers;
}
function scimJson(value: unknown, status = 200, extra: HeadersInit = {}): Response {
  return new Response(JSON.stringify(value), { status, headers: scimHeaders(extra) });
}
function tokenMatches(header: string | null, expected: string): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  const provided = Buffer.from(header.slice(7), "utf8");
  const wanted = Buffer.from(expected, "utf8");
  return provided.length === wanted.length && timingSafeEqual(provided, wanted);
}
function parseUser(value: unknown, existing?: ScimUser): Omit<ScimUser, "id" | "meta"> {
  const input = record(value, "User");
  const userName = boundedText(input.userName ?? existing?.userName, "userName");
  const active = input.active === undefined ? (existing?.active ?? true) : input.active;
  if (typeof active !== "boolean") throw new ScimFault(400, "invalidValue", "active must be a boolean.");
  const rawName = input.name === undefined ? existing?.name : input.name;
  let name: ScimName | undefined;
  if (rawName !== undefined) {
    const n = record(rawName, "name");
    name = {
      ...(optionalText(n.formatted, "name.formatted", 512) ? { formatted: optionalText(n.formatted, "name.formatted", 512)! } : {}),
      ...(optionalText(n.familyName, "name.familyName") ? { familyName: optionalText(n.familyName, "name.familyName")! } : {}),
      ...(optionalText(n.givenName, "name.givenName") ? { givenName: optionalText(n.givenName, "name.givenName")! } : {}),
      ...(optionalText(n.middleName, "name.middleName") ? { middleName: optionalText(n.middleName, "name.middleName")! } : {}),
      ...(optionalText(n.honorificPrefix, "name.honorificPrefix") ? { honorificPrefix: optionalText(n.honorificPrefix, "name.honorificPrefix")! } : {}),
      ...(optionalText(n.honorificSuffix, "name.honorificSuffix") ? { honorificSuffix: optionalText(n.honorificSuffix, "name.honorificSuffix")! } : {}),
    };
  }
  const rawEmails = input.emails === undefined ? existing?.emails : input.emails;
  let emails: ScimEmail[] | undefined;
  if (rawEmails !== undefined) {
    if (!Array.isArray(rawEmails) || rawEmails.length > 50) throw new ScimFault(400, "invalidValue", "emails must be an array with at most 50 entries.");
    emails = rawEmails.map((entry, index) => {
      const email = record(entry, "emails[" + index + "]");
      const type = optionalText(email.type, "emails.type", 32);
      const display = optionalText(email.display, "emails.display", 320);
      if (email.primary !== undefined && typeof email.primary !== "boolean") throw new ScimFault(400, "invalidValue", "emails.primary must be a boolean.");
      return {
        value: boundedText(email.value, "emails.value", 320),
        ...(type ? { type } : {}),
        ...(display ? { display } : {}),
        ...(email.primary !== undefined ? { primary: email.primary as boolean } : {}),
      };
    });
  }
  const externalId = optionalText(input.externalId === undefined ? existing?.externalId : input.externalId, "externalId");
  const displayName = optionalText(input.displayName === undefined ? existing?.displayName : input.displayName, "displayName");
  const title = optionalText(input.title === undefined ? existing?.title : input.title, "title");
  const userType = optionalText(input.userType === undefined ? existing?.userType : input.userType, "userType");
  const preferredLanguage = optionalText(input.preferredLanguage === undefined ? existing?.preferredLanguage : input.preferredLanguage, "preferredLanguage");
  const locale = optionalText(input.locale === undefined ? existing?.locale : input.locale, "locale");
  const timezone = optionalText(input.timezone === undefined ? existing?.timezone : input.timezone, "timezone");
  return {
    userName, active, ...(externalId ? { externalId } : {}), ...(displayName ? { displayName } : {}),
    ...(name ? { name } : {}), ...(emails ? { emails } : {}), ...(title ? { title } : {}),
    ...(userType ? { userType } : {}), ...(preferredLanguage ? { preferredLanguage } : {}),
    ...(locale ? { locale } : {}), ...(timezone ? { timezone } : {}),
  };
}
function parseMemberList(value: unknown, state: ScimState): ScimMember[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 10_000) throw new ScimFault(400, "invalidValue", "members must be an array with at most 10000 entries.");
  const result: ScimMember[] = [];
  for (const entry of value) {
    const member = record(entry, "Group member");
    if (member.type !== undefined && member.type !== "User") throw new ScimFault(400, "invalidValue", "Only direct User group members are supported; nested Group members are not accepted.");
    const id = boundedText(member.value, "members.value", 128);
    const user = state.users.find(candidate => candidate.id === id);
    if (!user) throw new ScimFault(400, "invalidValue", "Group member references an unknown User id.");
    if (!result.some(candidate => candidate.value === id)) result.push({ value: id, type: "User", display: user.displayName ?? user.userName });
  }
  return result;
}
function uniqueUserName(state: ScimState, userName: string, exceptId?: string): void {
  const normalized = userName.toLocaleLowerCase("en-US");
  if (state.users.some(user => user.id !== exceptId && user.userName.toLocaleLowerCase("en-US") === normalized)) {
    throw new ScimFault(409, "uniqueness", "userName must be unique.");
  }
}
function uniqueGroupName(state: ScimState, displayName: string, exceptId?: string): void {
  const normalized = displayName.toLocaleLowerCase("en-US");
  if (state.groups.some(group => group.id !== exceptId && group.displayName.toLocaleLowerCase("en-US") === normalized)) {
    throw new ScimFault(409, "uniqueness", "Group displayName must be unique.");
  }
}
function etagFor(resource: ScimUser | ScimGroup): string { return resource.meta.version; }
function checkIfMatch(request: Request, resource: ScimUser | ScimGroup): void {
  const condition = request.headers.get("if-match");
  if (!condition || condition.trim() === "*") return;
  if (condition.split(",").map(value => value.trim()).includes(etagFor(resource))) return;
  throw new ScimFault(412, "versionMismatch", "The resource has changed since the supplied If-Match version.");
}
function touch<T extends ScimUser | ScimGroup>(state: ScimState, resource: T, type: "User" | "Group"): T {
  state.revision += 1;
  const now = new Date().toISOString();
  resource.meta = { resourceType: type, created: resource.meta.created, lastModified: now, version: 'W/"' + state.revision + '"' };
  return resource;
}
function userView(user: ScimUser, state: ScimState, basePath: string): JsonObject {
  const groups = state.groups.filter(group => group.members.some(member => member.value === user.id))
    .map(group => ({ value: group.id, display: group.displayName, type: "direct", "$ref": basePath + "/Groups/" + group.id }));
  return { schemas: [USER_SCHEMA], ...user, groups, meta: { ...user.meta, location: basePath + "/Users/" + user.id } };
}
function groupView(group: ScimGroup, basePath: string): JsonObject {
  return {
    schemas: [GROUP_SCHEMA], ...group,
    members: group.members.map(member => ({ ...member, "$ref": basePath + "/Users/" + member.value })),
    meta: { ...group.meta, location: basePath + "/Groups/" + group.id },
  };
}
function listResponse<T>(resources: T[], total: number, startIndex: number): JsonObject {
  return { schemas: [LIST_SCHEMA], totalResults: total, startIndex, itemsPerPage: resources.length, Resources: resources };
}
function parsePage(url: URL): { startIndex: number; count: number } {
  const startRaw = url.searchParams.get("startIndex") ?? "1";
  const countRaw = url.searchParams.get("count") ?? String(MAX_PAGE_SIZE);
  const startIndex = Number(startRaw), count = Number(countRaw);
  if (!Number.isSafeInteger(startIndex) || startIndex < 1 || !Number.isSafeInteger(count) || count < 0) {
    throw new ScimFault(400, "invalidValue", "startIndex and count must be non-negative integers (startIndex starts at 1).");
  }
  return { startIndex, count: Math.min(count, MAX_PAGE_SIZE) };
}
function filterMatch(filter: string | null, allowed: string[]): ((resource: JsonObject) => boolean) {
  if (!filter) return () => true;
  const match = /^\s*([A-Za-z][A-Za-z0-9.]*)\s+eq\s+(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(true|false))\s*$/iu.exec(filter);
  if (!match || !allowed.includes(match[1]!.toLowerCase())) throw new ScimFault(400, "invalidFilter", "Only simple eq filters on supported SCIM attributes are supported.");
  const key = match[1]!.toLowerCase();
  const raw = match[2] ?? match[3] ?? match[4]!;
  const expected = key === "active" ? raw.toLowerCase() === "true" : raw.replace(/\\(["\\])/gu, "$1").toLocaleLowerCase("en-US");
  return resource => {
    const actual = key.split(".").reduce<unknown>((value, part) => {
      if (!value || typeof value !== "object") return undefined;
      const objectValue = value as JsonObject;
      const property = Object.keys(objectValue).find(candidate => candidate.toLowerCase() === part);
      return property ? objectValue[property] : undefined;
    }, resource);
    return key === "active" ? actual === expected : typeof actual === "string" && actual.toLocaleLowerCase("en-US") === expected;
  };
}
function serviceProviderConfig(basePath: string): JsonObject {
  return {
    schemas: [SERVICE_CONFIG_SCHEMA],
    documentationUri: "https://www.rfc-editor.org/rfc/rfc7644",
    patch: { supported: true },
    bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
    filter: { supported: true, maxResults: MAX_PAGE_SIZE },
    changePassword: { supported: false },
    sort: { supported: false },
    etag: { supported: true },
    authenticationSchemes: [{ type: "oauthbearertoken", name: "OAuth Bearer Token", description: "Bearer token configured by the Nakata administrator.", primary: true }],
    meta: { resourceType: "ServiceProviderConfig", location: basePath + "/ServiceProviderConfig" },
  };
}
function resourceTypes(basePath: string): JsonObject {
  const now = new Date().toISOString();
  const entries = [
    { schemas: ["urn:ietf:params:scim:schemas:core:2.0:ResourceType"], id: "User", name: "User", endpoint: "/Users", description: "SCIM User", schema: USER_SCHEMA, meta: { resourceType: "ResourceType", location: basePath + "/ResourceTypes/User", created: now, lastModified: now } },
    { schemas: ["urn:ietf:params:scim:schemas:core:2.0:ResourceType"], id: "Group", name: "Group", endpoint: "/Groups", description: "SCIM Group", schema: GROUP_SCHEMA, meta: { resourceType: "ResourceType", location: basePath + "/ResourceTypes/Group", created: now, lastModified: now } },
  ];
  return listResponse(entries, entries.length, 1);
}
function schemaList(): JsonObject {
  return listResponse([
    { schemas: ["urn:ietf:params:scim:schemas:core:2.0:Schema"], id: USER_SCHEMA, name: "User", description: "SCIM core User resource", attributes: [
      { name: "userName", type: "string", required: true, mutability: "readWrite", returned: "default", uniqueness: "server" },
      { name: "active", type: "boolean", required: false, mutability: "readWrite", returned: "default" },
      { name: "displayName", type: "string", required: false, mutability: "readWrite", returned: "default" },
      { name: "emails", type: "complex", multiValued: true, required: false, mutability: "readWrite", returned: "default" },
      { name: "groups", type: "complex", multiValued: true, required: false, mutability: "readOnly", returned: "default" },
    ] },
    { schemas: ["urn:ietf:params:scim:schemas:core:2.0:Schema"], id: GROUP_SCHEMA, name: "Group", description: "SCIM core Group resource", attributes: [
      { name: "displayName", type: "string", required: true, mutability: "readWrite", returned: "default", uniqueness: "server" },
      { name: "members", type: "complex", multiValued: true, required: false, mutability: "readWrite", returned: "default" },
    ] },
  ], 2, 1);
}

function patchUser(user: ScimUser, operations: unknown[]): void {
  for (const raw of operations) {
    const op = record(raw, "PatchOp operation");
    const action = boundedText(op.op, "PatchOp op", 16).toLowerCase();
    if (!["add", "replace", "remove"].includes(action)) throw new ScimFault(400, "invalidSyntax", "PatchOp op must be add, replace, or remove.");
    const pathValue = optionalText(op.path, "PatchOp path", 256);
    const path = pathValue ? pathValue.split(".").map(part => part.replace(/^[A-Z]/u, first => first.toLowerCase())).join(".") : undefined;
    if (!path) {
      if (action === "remove") throw new ScimFault(400, "invalidPath", "PatchOp remove requires a path.");
      const value = record(op.value, "PatchOp value");
      const update = parseUser(value, user);
      Object.assign(user, update);
      continue;
    }
    if (["groups", "id", "meta"].includes(path.toLowerCase())) throw new ScimFault(400, "mutability", "The " + path + " attribute is read-only.");
    if (action === "remove") {
      if (path === "active") user.active = true;
      else if (path === "name") delete user.name;
      else if (path === "emails") delete user.emails;
      else if (path === "displayName") delete user.displayName;
      else if (path === "externalId") delete user.externalId;
      else if (path === "title") delete user.title;
      else if (path.startsWith("name.")) {
        if (user.name) delete (user.name as JsonObject)[path.slice(5)];
      } else if (path.startsWith("emails[")) {
        const emailPath = /^emails\[(type|value)\s+eq\s+"((?:[^"\\]|\\.)*)"\](?:\.(value|type|primary|display))?$/iu.exec(path);
        if (!emailPath) throw new ScimFault(400, "invalidPath", "Unsupported User PatchOp path: " + path);
        const selector = emailPath[1]!.toLowerCase() as "type" | "value";
        const selectorValue = emailPath[2]!.replace(/\\(["\\])/gu, "$1");
        const subAttribute = emailPath[3]?.toLowerCase();
        const emails = user.emails ?? [];
        const matches = emails.filter(email => String(email[selector] ?? "").toLocaleLowerCase("en-US") === selectorValue.toLocaleLowerCase("en-US"));
        if (!subAttribute || subAttribute === "value") user.emails = emails.filter(email => !matches.includes(email));
        else {
          for (const email of matches) delete (email as JsonObject)[subAttribute];
          user.emails = emails;
        }
      } else throw new ScimFault(400, "invalidPath", "Unsupported User PatchOp path: " + path);
      continue;
    }
    const value = op.value;
    if (path === "active") {
      if (typeof value !== "boolean") throw new ScimFault(400, "invalidValue", "active must be boolean.");
      user.active = value;
    } else if (path === "userName") {
      user.userName = boundedText(value, "userName");
    } else if (path === "displayName") {
      user.displayName = boundedText(value, "displayName");
    } else if (path === "externalId") {
      user.externalId = boundedText(value, "externalId");
    } else if (path === "title") {
      user.title = boundedText(value, "title");
    } else if (path === "name") {
      const parsed = record(value, "name");
      user.name = {
        ...(optionalText(parsed.formatted, "name.formatted", 512) ? { formatted: optionalText(parsed.formatted, "name.formatted", 512)! } : {}),
        ...(optionalText(parsed.givenName, "name.givenName") ? { givenName: optionalText(parsed.givenName, "name.givenName")! } : {}),
        ...(optionalText(parsed.familyName, "name.familyName") ? { familyName: optionalText(parsed.familyName, "name.familyName")! } : {}),
      };
    } else if (path === "name.givenName" || path === "name.familyName") {
      const name = user.name ?? {};
      if (path === "name.givenName") name.givenName = boundedText(value, path);
      else name.familyName = boundedText(value, path);
      user.name = name;
    } else if (path === "emails") {
      const parsed = parseUser({ userName: user.userName, emails: value }, user);
      user.emails = parsed.emails;
    } else {
      const emailPath = /^emails\[(type|value)\s+eq\s+"((?:[^"\\]|\\.)*)"\](?:\.(value|type|primary|display))?$/iu.exec(path);
      if (!emailPath) throw new ScimFault(400, "invalidPath", "Unsupported User PatchOp path: " + path);
      const selector = emailPath[1]!.toLowerCase() as "type" | "value";
      const selectorValue = emailPath[2]!.replace(/\\(["\\])/gu, "$1");
      const subAttribute = emailPath[3]?.toLowerCase() as "value" | "type" | "primary" | "display" | undefined;
      const emails = [...(user.emails ?? [])];
      const matches = emails.filter(email => String(email[selector] ?? "").toLocaleLowerCase("en-US") === selectorValue.toLocaleLowerCase("en-US"));
      if (!subAttribute) {
        if (action === "remove") {
          user.emails = emails.filter(email => !matches.includes(email));
        } else {
          const parsed = parseUser({ userName: user.userName, emails: Array.isArray(value) ? value : [value] }, user).emails ?? [];
          user.emails = action === "add"
            ? [...emails, ...parsed.filter(email => !emails.some(current => current.value === email.value && current.type === email.type))]
            : [...emails.filter(email => !matches.includes(email)), ...parsed];
        }
      } else if (action === "remove") {
        if (subAttribute === "value") {
          user.emails = emails.filter(email => !matches.includes(email));
        } else {
          for (const email of matches) delete (email as JsonObject)[subAttribute];
          user.emails = emails;
        }
      } else {
        if (subAttribute === "primary" && typeof value !== "boolean") throw new ScimFault(400, "invalidValue", "emails.primary must be a boolean.");
        if (subAttribute !== "primary") boundedText(value, "emails." + subAttribute, 320);
        if (matches.length === 0) {
          if (subAttribute !== "value" || selector !== "type") throw new ScimFault(400, "noTarget", "No matching email value exists for the requested PatchOp path.");
          const email = { value: boundedText(value, "emails.value", 320), type: selectorValue };
          user.emails = [...emails, email];
        } else {
          for (const email of matches) {
            if (subAttribute === "value") email.value = boundedText(value, "emails.value", 320);
            else if (subAttribute === "type") email.type = boundedText(value, "emails.type", 32);
            else if (subAttribute === "display") email.display = boundedText(value, "emails.display", 320);
            else email.primary = value as boolean;
          }
          user.emails = emails;
        }
      }
    }
  }
  uniqueUserNameFromPatch(user);
}
function uniqueUserNameFromPatch(user: ScimUser): void {
  if (!user.userName.trim()) throw new ScimFault(400, "invalidValue", "userName cannot be empty.");
}
function patchGroup(group: ScimGroup, operations: unknown[], state: ScimState): void {
  for (const raw of operations) {
    const op = record(raw, "PatchOp operation");
    const action = boundedText(op.op, "PatchOp op", 16).toLowerCase();
    if (!["add", "replace", "remove"].includes(action)) throw new ScimFault(400, "invalidSyntax", "PatchOp op must be add, replace, or remove.");
    const pathValue = optionalText(op.path, "PatchOp path", 256);
    const path = pathValue ? pathValue.split(".").map(part => part.replace(/^[A-Z]/u, first => first.toLowerCase())).join(".") : undefined;
    if (!path) {
      if (action === "remove") throw new ScimFault(400, "invalidPath", "PatchOp remove requires a path.");
      const value = record(op.value, "PatchOp value");
      if (value.displayName !== undefined) group.displayName = boundedText(value.displayName, "displayName");
      if (value.externalId !== undefined) group.externalId = optionalText(value.externalId, "externalId");
      if (value.members !== undefined) {
        const incoming = parseMemberList(value.members, state);
        group.members = action === "add"
          ? [...group.members, ...incoming.filter(member => !group.members.some(current => current.value === member.value))]
          : incoming;
      }
      continue;
    }
    if (path === "displayName") {
      if (action === "remove") throw new ScimFault(400, "mutability", "Group displayName is required.");
      group.displayName = boundedText(op.value, "displayName");
      continue;
    }
    if (path === "externalId") {
      if (action === "remove") delete group.externalId;
      else group.externalId = boundedText(op.value, "externalId");
      continue;
    }
    if (path === "members") {
      if (action === "remove") group.members = [];
      else {
        const incoming = parseMemberList(Array.isArray(op.value) ? op.value : [op.value], state);
        group.members = action === "add"
          ? [...group.members, ...incoming.filter(member => !group.members.some(current => current.value === member.value))]
          : incoming;
      }
      continue;
    }
    const memberMatch = /^members\[value\s+eq\s+"([^"]+)"\]$/iu.exec(path);
    if (memberMatch) {
      const id = memberMatch[1]!;
      if (action === "remove") group.members = group.members.filter(member => member.value !== id);
      else {
        const incoming = parseMemberList([op.value], state);
        group.members = [...group.members, ...incoming.filter(member => !group.members.some(current => current.value === member.value))];
      }
      continue;
    }
    throw new ScimFault(400, "invalidPath", "Unsupported Group PatchOp path: " + path);
  }
}

export function createEnterpriseScimHandler(options: EnterpriseScimServiceOptions): (request: Request) => Promise<Response> {
  if (!options.token || Buffer.byteLength(options.token) < 32) throw new Error("SCIM provisioning bearer token must be at least 32 bytes.");
  const storePath = validateStorePath(options.storePath);
  const basePath = (options.basePath ?? "/scim/v2").replace(/\/$/u, "");
  if (!basePath.startsWith("/") || basePath.includes("?") || basePath.includes("#")) throw new Error("invalid SCIM base path.");
  safeDirectory(dirname(storePath));

  return async (request: Request): Promise<Response> => {
    try {
      const url = new URL(request.url);
      if (url.pathname !== basePath && !url.pathname.startsWith(basePath + "/")) return new Response("Not Found", { status: 404 });
      if (request.headers.has("origin")) return new Response("Forbidden", { status: 403, headers: { "cache-control": "no-store" } });
      if (!tokenMatches(request.headers.get("authorization"), options.token)) {
        return new Response("Unauthorized", { status: 401, headers: { "www-authenticate": 'Bearer realm="nakata-scim", charset="UTF-8"', "cache-control": "no-store" } });
      }
      const relative = url.pathname.slice(basePath.length).replace(/^\//u, "");
      if (request.method === "GET" && relative === "ServiceProviderConfig") return scimJson(serviceProviderConfig(basePath));
      if (request.method === "GET" && relative === "ResourceTypes") return scimJson(resourceTypes(basePath));
      if (request.method === "GET" && relative.startsWith("ResourceTypes/")) {
        const typeId = decodeURIComponent(relative.slice("ResourceTypes/".length));
        const types = resourceTypes(basePath).Resources as JsonObject[];
        const resourceType = types.find(item => item.id === typeId);
        if (!resourceType) throw new ScimFault(404, undefined, "ResourceType not found.");
        return scimJson(resourceType);
      }
      if (request.method === "GET" && relative === "Schemas") return scimJson(schemaList());
      if (request.method === "GET" && relative.startsWith("Schemas/")) {
        const schemaId = decodeURIComponent(relative.slice("Schemas/".length));
        const schemas = schemaList().Resources as JsonObject[];
        const schema = schemas.find(item => item.id === schemaId);
        if (!schema) throw new ScimFault(404, undefined, "Schema not found.");
        return scimJson(schema);
      }
      if (request.method === "GET" && relative === "healthz") return scimJson({ ok: true, service: "nakata-scim-provisioning" });

      const body = async (): Promise<JsonObject> => {
        const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
        if (contentType !== "application/scim+json" && contentType !== "application/json") throw new ScimFault(415, undefined, "Content-Type must be application/scim+json or application/json.");
        const declared = Number(request.headers.get("content-length") ?? 0);
        if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw new ScimFault(413, "tooLarge", "Request body exceeds 1 MiB.");
        const raw = await request.text();
        if (Buffer.byteLength(raw) > MAX_BODY_BYTES) throw new ScimFault(413, "tooLarge", "Request body exceeds 1 MiB.");
        try { return record(JSON.parse(raw) as unknown, "SCIM body"); }
        catch (error) {
          if (error instanceof ScimFault) throw error;
          throw new ScimFault(400, "invalidSyntax", "Request body is not valid JSON.");
        }
      };

      if (relative === "Users" || relative.startsWith("Users/")) {
        const id = relative.startsWith("Users/") ? decodeURIComponent(relative.slice(6)) : undefined;
        if (request.method === "GET" && !id) {
          const state = readSnapshot(storePath);
          const filter = filterMatch(url.searchParams.get("filter"), ["username", "externalid", "active", "displayname"]);
          const matches = state.users.filter(user => filter(user as unknown as JsonObject));
          const page = parsePage(url);
          const selected = matches.slice(page.startIndex - 1, page.startIndex - 1 + page.count).map(user => userView(user, state, basePath));
          return scimJson(listResponse(selected, matches.length, page.startIndex));
        }
        if (request.method === "POST" && !id) {
          const input = await body();
          if (!Array.isArray(input.schemas) || !input.schemas.includes(USER_SCHEMA)) throw new ScimFault(400, "invalidValue", "schemas must include the SCIM core User schema.");
          const created = transact(storePath, state => {
            const fields = parseUser(input);
            uniqueUserName(state, fields.userName);
            if (fields.externalId && state.users.some(user => user.externalId === fields.externalId)) throw new ScimFault(409, "uniqueness", "externalId must be unique.");
            const now = new Date().toISOString();
            const user: ScimUser = { id: randomUUID(), ...fields, meta: { resourceType: "User", created: now, lastModified: now, version: 'W/"' + (state.revision + 1) + '"' } };
            touch(state, user, "User");
            state.users.push(user);
            return userView(user, state, basePath);
          });
          return scimJson(created, 201, { location: basePath + "/Users/" + String(created.id), etag: String((created.meta as JsonObject).version) });
        }
        if (!id) return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, POST" } });
        if (id.length > 128) throw new ScimFault(404, undefined, "User not found.");
        if (request.method === "GET") {
          const state = readSnapshot(storePath);
          const user = state.users.find(candidate => candidate.id === id);
          if (!user) throw new ScimFault(404, undefined, "User not found.");
          const view = userView(user, state, basePath);
          if (request.headers.get("if-none-match") === user.meta.version) return new Response(null, { status: 304, headers: scimHeaders({ etag: user.meta.version }) });
          return scimJson(view, 200, { etag: user.meta.version });
        }
        if (request.method === "PUT" || request.method === "PATCH") {
          const input = await body();
          const updated = transact(storePath, state => {
            const user = state.users.find(candidate => candidate.id === id);
            if (!user) throw new ScimFault(404, undefined, "User not found.");
            checkIfMatch(request, user);
            if (request.method === "PUT") {
              if (!Array.isArray(input.schemas) || !input.schemas.includes(USER_SCHEMA)) throw new ScimFault(400, "invalidValue", "schemas must include the SCIM core User schema.");
              const fields = parseUser(input);
              uniqueUserName(state, fields.userName, id);
              if (fields.externalId && state.users.some(candidate => candidate.id !== id && candidate.externalId === fields.externalId)) throw new ScimFault(409, "uniqueness", "externalId must be unique.");
              Object.assign(user, fields);
            } else {
              if (!Array.isArray(input.schemas) || !input.schemas.includes(PATCH_SCHEMA)) throw new ScimFault(400, "invalidValue", "schemas must include the SCIM PatchOp schema.");
              if (!Array.isArray(input.Operations) || input.Operations.length < 1 || input.Operations.length > 100) throw new ScimFault(400, "invalidSyntax", "PatchOp requires 1 to 100 Operations.");
              patchUser(user, input.Operations);
              uniqueUserName(state, user.userName, id);
            }
            if (user.externalId && state.users.some(candidate => candidate.id !== id && candidate.externalId === user.externalId)) throw new ScimFault(409, "uniqueness", "externalId must be unique.");
            touch(state, user, "User");
            return userView(user, state, basePath);
          });
          return scimJson(updated, 200, { etag: String((updated.meta as JsonObject).version) });
        }
        if (request.method === "DELETE") {
          transact(storePath, state => {
            const userIndex = state.users.findIndex(candidate => candidate.id === id);
            if (userIndex < 0) throw new ScimFault(404, undefined, "User not found.");
            checkIfMatch(request, state.users[userIndex]!);
            state.users.splice(userIndex, 1);
            for (const group of state.groups) {
              const remaining = group.members.filter(member => member.value !== id);
              if (remaining.length !== group.members.length) touch(state, group, "Group");
              group.members = remaining;
            }
            state.revision += 1;
          });
          return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
        }
        return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, PUT, PATCH, DELETE" } });
      }

      if (relative === "Groups" || relative.startsWith("Groups/")) {
        const id = relative.startsWith("Groups/") ? decodeURIComponent(relative.slice(7)) : undefined;
        if (request.method === "GET" && !id) {
          const state = readSnapshot(storePath);
          const filter = filterMatch(url.searchParams.get("filter"), ["displayname", "externalid"]);
          const matches = state.groups.filter(group => filter(group as unknown as JsonObject));
          const page = parsePage(url);
          const selected = matches.slice(page.startIndex - 1, page.startIndex - 1 + page.count).map(group => groupView(group, basePath));
          return scimJson(listResponse(selected, matches.length, page.startIndex));
        }
        if (request.method === "POST" && !id) {
          const input = await body();
          if (!Array.isArray(input.schemas) || !input.schemas.includes(GROUP_SCHEMA)) throw new ScimFault(400, "invalidValue", "schemas must include the SCIM core Group schema.");
          const created = transact(storePath, state => {
            const displayName = boundedText(input.displayName, "displayName");
            uniqueGroupName(state, displayName);
            const externalId = optionalText(input.externalId, "externalId");
            if (externalId && state.groups.some(candidate => candidate.externalId === externalId)) throw new ScimFault(409, "uniqueness", "externalId must be unique.");
            const now = new Date().toISOString();
            const group: ScimGroup = {
              id: randomUUID(), displayName,
              ...(externalId ? { externalId } : {}),
              members: parseMemberList(input.members, state),
              meta: { resourceType: "Group", created: now, lastModified: now, version: 'W/"' + (state.revision + 1) + '"' },
            };
            touch(state, group, "Group");
            state.groups.push(group);
            return groupView(group, basePath);
          });
          return scimJson(created, 201, { location: basePath + "/Groups/" + String(created.id), etag: String((created.meta as JsonObject).version) });
        }
        if (!id) return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, POST" } });
        if (id.length > 128) throw new ScimFault(404, undefined, "Group not found.");
        if (request.method === "GET") {
          const state = readSnapshot(storePath);
          const group = state.groups.find(candidate => candidate.id === id);
          if (!group) throw new ScimFault(404, undefined, "Group not found.");
          if (request.headers.get("if-none-match") === group.meta.version) return new Response(null, { status: 304, headers: scimHeaders({ etag: group.meta.version }) });
          return scimJson(groupView(group, basePath), 200, { etag: group.meta.version });
        }
        if (request.method === "PUT" || request.method === "PATCH") {
          const input = await body();
          const updated = transact(storePath, state => {
            const group = state.groups.find(candidate => candidate.id === id);
            if (!group) throw new ScimFault(404, undefined, "Group not found.");
            checkIfMatch(request, group);
            if (request.method === "PUT") {
              if (!Array.isArray(input.schemas) || !input.schemas.includes(GROUP_SCHEMA)) throw new ScimFault(400, "invalidValue", "schemas must include the SCIM core Group schema.");
              const displayName = boundedText(input.displayName, "displayName");
              uniqueGroupName(state, displayName, id);
              group.displayName = displayName;
              group.externalId = optionalText(input.externalId, "externalId");
              group.members = parseMemberList(input.members, state);
            } else {
              if (!Array.isArray(input.schemas) || !input.schemas.includes(PATCH_SCHEMA)) throw new ScimFault(400, "invalidValue", "schemas must include the SCIM PatchOp schema.");
              if (!Array.isArray(input.Operations) || input.Operations.length < 1 || input.Operations.length > 100) throw new ScimFault(400, "invalidSyntax", "PatchOp requires 1 to 100 Operations.");
              patchGroup(group, input.Operations, state);
              uniqueGroupName(state, group.displayName, id);
            }
            if (group.externalId && state.groups.some(candidate => candidate.id !== id && candidate.externalId === group.externalId)) throw new ScimFault(409, "uniqueness", "externalId must be unique.");
            touch(state, group, "Group");
            return groupView(group, basePath);
          });
          return scimJson(updated, 200, { etag: String((updated.meta as JsonObject).version) });
        }
        if (request.method === "DELETE") {
          transact(storePath, state => {
            const index = state.groups.findIndex(candidate => candidate.id === id);
            if (index < 0) throw new ScimFault(404, undefined, "Group not found.");
            checkIfMatch(request, state.groups[index]!);
            state.groups.splice(index, 1);
            state.revision += 1;
          });
          return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
        }
        return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, PUT, PATCH, DELETE" } });
      }
      return new Response("Not Found", { status: 404 });
    } catch (error) {
      if (error instanceof ScimFault) return scimError(error);
      return scimError(new ScimFault(500, undefined, "Internal SCIM server error."));
    }
  };
}

export function startEnterpriseScimServer(options: EnterpriseScimServerOptions): ReturnType<typeof Bun.serve> {
  if (options.hostname !== "127.0.0.1" && options.hostname !== "::1") throw new Error("SCIM server must bind to loopback; use a TLS reverse proxy for remote IdP traffic.");
  if (!Number.isSafeInteger(options.port) || options.port < 1 || options.port > 65_535) throw new Error("SCIM server port must be between 1 and 65535.");
  return Bun.serve({ hostname: options.hostname, port: options.port, fetch: createEnterpriseScimHandler(options) });
}
