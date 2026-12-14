import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from "node:crypto";
import { createServer } from "node:http";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  type Stats,
  unlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { runtimeHome } from "../profile/runtime.ts";
import { atomicWriteFile } from "../utils/atomic-write.ts";
import { base64url, computeCodeChallenge, generateCodeVerifier, generateState } from "../auth/pkce.ts";
import { openInBrowser } from "../auth/login.ts";
import {
  assertEnterpriseIntegrationEndpointAllowed,
  enterprisePolicyStatus,
  setEnterpriseIdentityGate,
} from "./enterprise-policy.ts";
import {
  applyEnterpriseEgressProxy,
  checkScimProvisioning,
  enterpriseIntegrationsRequired,
  loadEnterpriseIntegrationConfig,
  type EnterpriseIntegrationConfig,
} from "./enterprise-integrations.ts";

import { checkEnterpriseScimUserProvisioning } from "./enterprise-scim-service.ts";

interface OidcMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
}
export interface OidcClaims {
  iss: string;
  aud: string | string[];
  exp: number;
  iat: number;
  nbf?: number;
  sub: string;
  nonce: string;
  tid?: string;
  email?: string;
  email_verified?: boolean;
  preferred_username?: string;
  upn?: string;
  name?: string;
  groups?: string[];
  [key: string]: unknown;
}
interface StoredEnterpriseIdentity {
  version: 1;
  issuer: string;
  clientId: string;
  idToken: string;
  savedAt: string;
}
export interface EnterpriseIdentityStatus {
  configured: boolean;
  required: boolean;
  authenticated: boolean;
  email?: string;
  displayName?: string;
  reason?: string;
  expiresAt?: string;
}
const MAX_HTTP_BYTES = 1024 * 1024;
const MAX_ID_TOKEN_CHARS = 64 * 1024;
const MAX_STORED_IDENTITY_BYTES = MAX_ID_TOKEN_CHARS + 4096;
const MAX_EMAIL_CHARS = 320;
const BASE64URL_SEGMENT_RE = /^[A-Za-z0-9_-]+$/;

function parseValidatedEmail(value: unknown): { email: string; local: string; domain: string } | null {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_EMAIL_CHARS) return null;
  if (/[\s\u0000-\u001f\u007f]/.test(value)) return null;
  const atIndex = value.indexOf("@");
  if (atIndex <= 0 || atIndex !== value.lastIndexOf("@")) return null;
  const local = value.slice(0, atIndex);
  const domain = value.slice(atIndex + 1);
  if (!local || !domain || domain.startsWith(".") || domain.endsWith(".") || domain.includes("..")) return null;
  return { email: value.toLowerCase(), local, domain: domain.toLowerCase() };
}

export function extractOidcEmail(claims: Record<string, unknown>): string | undefined {
  const candidates = claims.email_verified === false
    ? [claims.preferred_username, claims.upn]
    : [claims.email, claims.preferred_username, claims.upn];
  for (const candidate of candidates) {
    const parsed = parseValidatedEmail(candidate);
    if (parsed) return parsed.email;
  }
  return undefined;
}

export function isOidcEmailDomainAllowed(email: string, allowedDomains: readonly string[]): boolean {
  const parsed = parseValidatedEmail(email);
  if (!parsed || !Array.isArray(allowedDomains) || allowedDomains.length === 0) return false;
  return allowedDomains.some(allowed => {
    if (typeof allowed !== "string") return false;
    const normalized = allowed.trim().toLowerCase();
    return normalized.length > 0 && parsed.domain === normalized;
  });
}

export function safeTokenEqual(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const digestA = createHash("sha256").update(a, "utf8").digest();
  const digestB = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(digestA, digestB);
}

function identityPath(): string {
  return join(runtimeHome(), ".svelka", "enterprise-identity.json");
}
function identityConfig(config: EnterpriseIntegrationConfig | null) {
  return config?.identity;
}
function decodeJsonSegment<T>(segment: string): T {
  const value: unknown = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("OIDC token contains an invalid JSON segment.");
  return value as T;
}
async function fetchBoundedJson(url: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
  assertEnterpriseIntegrationEndpointAllowed(url);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await fetch(url, { ...init, signal: init.signal ?? controller.signal, cache: "no-store", redirect: "error" });
    if (!response.ok) throw new Error("OIDC endpoint returned HTTP " + response.status + " (" + new URL(url).hostname + ").");
    const declared = Number(response.headers.get("content-length") ?? 0);
    if (declared > MAX_HTTP_BYTES) throw new Error("OIDC response exceeds the size limit.");
    if (!response.body) throw new Error("OIDC endpoint returned an empty response.");
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        total += next.value.byteLength;
        if (total > MAX_HTTP_BYTES) {
          await reader.cancel();
          throw new Error("OIDC response exceeds the size limit.");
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
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("OIDC endpoint returned an invalid JSON object.");
    return value as Record<string, unknown>;
  } finally {
    clearTimeout(timeout);
  }
}
async function discover(issuer: string): Promise<OidcMetadata> {
  const url = issuer.replace(/\/$/, "") + "/.well-known/openid-configuration";
  const metadata = await fetchBoundedJson(url);
  if (metadata.issuer !== issuer) throw new Error("OIDC discovery issuer does not exactly match the administrator-configured issuer.");
  const authorizationEndpoint = metadata.authorization_endpoint;
  const tokenEndpoint = metadata.token_endpoint;
  const jwksUri = metadata.jwks_uri;
  if (typeof authorizationEndpoint !== "string" || typeof tokenEndpoint !== "string" || typeof jwksUri !== "string") {
    throw new Error("OIDC discovery document is missing required endpoints.");
  }
  for (const endpoint of [authorizationEndpoint, tokenEndpoint, jwksUri]) assertEnterpriseIntegrationEndpointAllowed(endpoint);
  return { issuer, authorization_endpoint: authorizationEndpoint, token_endpoint: tokenEndpoint, jwks_uri: jwksUri };
}
export function parseJwt(token: string): { header: Record<string, unknown>; claims: OidcClaims; signed: string; signature: Buffer } {
  if (typeof token !== "string") throw new Error("OIDC ID token has an invalid compact representation.");
  if (token.length > MAX_ID_TOKEN_CHARS) throw new Error("OIDC ID token exceeds the configured size limit.");
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some(part => !part || !BASE64URL_SEGMENT_RE.test(part))) {
    throw new Error("OIDC ID token has an invalid compact representation.");
  }
  if (parts.some(part => part.length % 4 === 1)) {
    throw new Error("OIDC ID token has an invalid base64url segment length.");
  }
  const headerBytes = Buffer.from(parts[0]!, "base64url");
  const claimsBytes = Buffer.from(parts[1]!, "base64url");
  const signature = Buffer.from(parts[2]!, "base64url");
  if (
    headerBytes.toString("base64url") !== parts[0] ||
    claimsBytes.toString("base64url") !== parts[1] ||
    signature.toString("base64url") !== parts[2]
  ) {
    throw new Error("OIDC ID token contains a non-canonical base64url segment.");
  }
  const header = decodeJsonSegment<Record<string, unknown>>(parts[0]!);
  const claims = decodeJsonSegment<OidcClaims>(parts[1]!);
  return { header, claims, signed: `${parts[0]}.${parts[1]}`, signature };
}
export async function verifyEnterpriseIdToken(token: string, config: EnterpriseIntegrationConfig, expectedNonce?: string): Promise<OidcClaims> {
  const identity = identityConfig(config);
  if (!identity) throw new Error("Enterprise OIDC identity provider is not configured.");
  const metadata = await discover(identity.issuer);
  const parsed = parseJwt(token);
  if (parsed.header.alg !== "RS256" || typeof parsed.header.kid !== "string") {
    throw new Error("Enterprise OIDC accepts only RS256-signed ID tokens with a key ID.");
  }
  const jwks = await fetchBoundedJson(metadata.jwks_uri);
  if (!Array.isArray(jwks.keys)) throw new Error("OIDC JWKS document has no key set.");
  const candidates = (jwks.keys as unknown[]).filter((key): key is JsonWebKey & { kid?: string; kty?: string; use?: string; alg?: string } =>
    !!key && typeof key === "object" && !Array.isArray(key));
  const jwk = candidates.find(key =>
    key.kid === parsed.header.kid && key.kty === "RSA" &&
    (key.use === undefined || key.use === "sig") &&
    (key.alg === undefined || key.alg === "RS256"));
  if (!jwk) throw new Error("OIDC signing key was not found in the provider JWKS.");
  const publicKey = createPublicKey({ key: jwk, format: "jwk" });
  if ((publicKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) {
    throw new Error("OIDC RSA signing key is weaker than the 2048-bit minimum.");
  }
  if (!verify("RSA-SHA256", Buffer.from(parsed.signed), publicKey, parsed.signature)) {
    throw new Error("OIDC ID token signature verification failed.");
  }
  const claims = parsed.claims;
  const now = Math.floor(Date.now() / 1000);
  if (claims.iss !== identity.issuer) throw new Error("OIDC ID token issuer mismatch.");
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(identity.clientId)) throw new Error("OIDC ID token audience does not include the Nakata enterprise client.");
  if (audiences.length > 1 && claims.azp !== identity.clientId) throw new Error("OIDC authorized-party claim mismatch.");
  if (!Number.isSafeInteger(claims.exp) || claims.exp <= now - 30) throw new Error("OIDC ID token has expired.");
  if (!Number.isSafeInteger(claims.iat) || claims.iat > now + 60 || claims.iat < now - 86_400) throw new Error("OIDC ID token issued-at time is invalid or too old.");
  if (claims.nbf !== undefined && (typeof claims.nbf !== "number" || !Number.isSafeInteger(claims.nbf) || claims.nbf > now + 30)) throw new Error("OIDC ID token is not yet valid.");
  if (typeof claims.sub !== "string" || !claims.sub.trim() || claims.sub.length > 512) throw new Error("OIDC subject is missing or invalid.");
  if (typeof claims.nonce !== "string" || claims.nonce.length < 16) throw new Error("OIDC nonce claim is missing.");
  if (expectedNonce !== undefined && !safeTokenEqual(claims.nonce, expectedNonce)) throw new Error("OIDC nonce validation failed.");
  if (identity.allowedTenants?.length && (typeof claims.tid !== "string" || !identity.allowedTenants.includes(claims.tid))) {
    throw new Error("OIDC identity is outside the configured tenant allowlist.");
  }
  if (identity.allowedGroups?.length) {
    if (!Array.isArray(claims.groups) || !claims.groups.some(group => typeof group === "string" && identity.allowedGroups!.includes(group))) {
      throw new Error("OIDC identity is not a member of an approved enterprise group.");
    }
  }
  const email = extractOidcEmail(claims);
  if (identity.allowedEmailDomains?.length) {
    if (!email || !isOidcEmailDomainAllowed(email, identity.allowedEmailDomains)) {
      throw new Error("OIDC identity email domain is not approved.");
    }
  }
  if (identity.requiredAmr?.length) {
    const amr = Array.isArray(claims.amr) ? claims.amr : typeof claims.amr === "string" ? [claims.amr] : [];
    if (!identity.requiredAmr.every(method => amr.includes(method))) {
      throw new Error("OIDC authentication assurance does not satisfy the configured MFA/authentication-method requirement.");
    }
  }
  if (email) (claims as OidcClaims & { _nakataEmail?: string })._nakataEmail = email;
  return claims;
}
function readStoredIdentity(): StoredEnterpriseIdentity | null {
  const path = identityPath();
  let fd: number | undefined;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) return null;
    if (typeof process.getuid === "function" && stat.uid !== process.getuid() && stat.uid !== 0) return null;
    if (stat.size > MAX_STORED_IDENTITY_BYTES) return null;
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const fstat = fstatSync(fd);
    if (!fstat.isFile() || (fstat.mode & 0o077) !== 0) return null;
    if (typeof process.getuid === "function" && fstat.uid !== process.getuid() && fstat.uid !== 0) return null;
    if (fstat.size > MAX_STORED_IDENTITY_BYTES) return null;
    const chunks: Buffer[] = [];
    const scratch = Buffer.allocUnsafe(8192);
    let total = 0;
    while (true) {
      const bytesRead = readSync(fd, scratch, 0, scratch.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_STORED_IDENTITY_BYTES) return null;
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
    }
    const raw: unknown = JSON.parse(Buffer.concat(chunks, total).toString("utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const doc = raw as Record<string, unknown>;
    if (doc.version !== 1 || typeof doc.issuer !== "string" || typeof doc.clientId !== "string" ||
      typeof doc.idToken !== "string" || typeof doc.savedAt !== "string") return null;
    return doc as unknown as StoredEnterpriseIdentity;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore close errors */ }
    }
  }
}
function saveStoredIdentity(identity: StoredEnterpriseIdentity): void {
  const path = identityPath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const dirStat = lstatSync(dirname(path));
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink() || (dirStat.mode & 0o077) !== 0) {
    throw new Error("Enterprise identity directory must be a private, non-symlink directory (0700).");
  }
  atomicWriteFile(path, JSON.stringify(identity, null, 2) + "\n");
  chmodSync(path, 0o600);
}
function identityRequired(config: EnterpriseIntegrationConfig | null): boolean {
  return config?.identity?.required === true || enterpriseIntegrationsRequired();
}
export async function refreshEnterpriseIdentityGate(): Promise<EnterpriseIdentityStatus> {
  let config: EnterpriseIntegrationConfig | null;
  try { config = loadEnterpriseIntegrationConfig(); }
  catch (error) {
    const reason = error instanceof Error ? error.message : "Enterprise integration config invalid.";
    setEnterpriseIdentityGate(true, false, reason);
    return { configured: false, required: true, authenticated: false, reason };
  }
  const identity = identityConfig(config);
  const required = identityRequired(config);
  if (!identity) {
    const reason = required ? "Enterprise OIDC provider is required but not configured." : "Enterprise SSO is optional and not configured.";
    setEnterpriseIdentityGate(required, false, reason);
    return { configured: false, required, authenticated: false, reason };
  }
  const proxy = applyEnterpriseEgressProxy(config);
  if (!proxy.ok && (proxy.configured || proxy.required || enterpriseIntegrationsRequired())) {
    const reason = "Required enterprise egress proxy is unavailable: " + proxy.detail;
    setEnterpriseIdentityGate(required, false, reason);
    return { configured: true, required, authenticated: false, reason };
  }
  const stored = readStoredIdentity();
  if (!stored || stored.issuer !== identity.issuer || stored.clientId !== identity.clientId) {
    const reason = "Run /sso login to authenticate with the configured company identity provider.";
    setEnterpriseIdentityGate(required, false, reason);
    return { configured: true, required, authenticated: false, reason };
  }
  try {
    const claims = await verifyEnterpriseIdToken(stored.idToken, config!);
    if (typeof claims.nonce !== "string" || claims.nonce.length < 16) throw new Error("Stored OIDC token has no nonce.");
    const email = (claims as OidcClaims & { _nakataEmail?: string })._nakataEmail ?? extractOidcEmail(claims);
    if (config!.scimProvisioning?.required || enterpriseIntegrationsRequired()) {
      if (!email) throw new Error("Inbound SCIM provisioning is required but the OIDC identity has no email/username claim.");
      const local = checkEnterpriseScimUserProvisioning(email, config!);
      if (!local.ok) throw new Error("Local SCIM provisioning check failed: " + local.detail);
    }
    if (config!.scim?.required) {
      if (!email) throw new Error("Outbound SCIM directory lookup is required but the OIDC identity has no email/username claim.");
      const scim = await checkScimProvisioning(email, config!);
      if (!scim.ok) throw new Error("Outbound SCIM directory check failed: " + scim.detail);
    }
    setEnterpriseIdentityGate(required, true, undefined, claims.exp * 1000 - 30_000, email);
    return {
      configured: true, required, authenticated: true,
      ...(email ? { email } : {}),
      ...(typeof claims.name === "string" ? { displayName: claims.name } : {}),
      expiresAt: new Date(claims.exp * 1000).toISOString(),
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Stored enterprise identity could not be verified.";
    setEnterpriseIdentityGate(required, false, reason);
    return { configured: true, required, authenticated: false, reason };
  }
}
export async function enterpriseSsoLogin(): Promise<EnterpriseIdentityStatus> {
  const policy = enterprisePolicyStatus();
  if (!policy.enabled || !policy.ready) throw new Error("Enable the optional Enterprise Security plugin and install a valid managed policy before company SSO login.");
  const config = loadEnterpriseIntegrationConfig();
  const identity = identityConfig(config);
  if (!identity) throw new Error("Company OIDC SSO is not configured by the administrator.");
  const proxy = applyEnterpriseEgressProxy(config);
  if (!proxy.ok && (proxy.configured || proxy.required || enterpriseIntegrationsRequired())) {
    throw new Error("Required enterprise egress proxy is unavailable: " + proxy.detail);
  }
  const metadata = await discover(identity.issuer);
  const redirect = new URL(identity.redirectUri);
  const verifier = generateCodeVerifier();
  const challenge = computeCodeChallenge(verifier);
  const state = generateState();
  const nonce = base64url(randomBytes(24));
  const authUrl = new URL(metadata.authorization_endpoint);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", identity.clientId);
  authUrl.searchParams.set("redirect_uri", identity.redirectUri);
  const scopes = [...new Set(["openid", "profile", "email", ...(identity.scopes ?? [])])];
  authUrl.searchParams.set("scope", scopes.join(" "));
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("nonce", nonce);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  const code = await new Promise<string>((resolve, reject) => {
    let settled = false;
    const server = createServer((request, response) => {
      try {
        const incoming = new URL(request.url ?? "/", identity.redirectUri);
        if (incoming.pathname !== redirect.pathname || request.method !== "GET") {
          response.writeHead(404); response.end("not found"); return;
        }
        const incomingState = incoming.searchParams.get("state");
        if (incomingState === null || !safeTokenEqual(incomingState, state)) {
          response.writeHead(400); response.end("state mismatch"); return;
        }
        const error = incoming.searchParams.get("error");
        if (error) {
          response.writeHead(400); response.end("company sign-in failed");
          finish(new Error("Company identity provider rejected the sign-in request."));
          return;
        }
        const value = incoming.searchParams.get("code");
        if (!value || value.length > 16_384) {
          response.writeHead(400); response.end("invalid authorization code");
          finish(new Error("OIDC callback did not include a valid authorization code."));
          return;
        }
        response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        response.end("<!doctype html><title>Nakata SSO</title><p>Company sign-in complete. You may close this tab.</p>");
        finish(undefined, value);
      } catch {
        response.writeHead(400); response.end("invalid callback");
        finish(new Error("Invalid OIDC callback."));
      }
    });
    const timeout = setTimeout(() => finish(new Error("Company SSO login timed out.")), 300_000);
    function finish(error?: Error, value?: string): void {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      try { server.close(); } catch { /* server may not have started listening */ }
      if (error) reject(error);
      else if (value) resolve(value);
      else reject(new Error("OIDC callback ended without an authorization code."));
    }
    server.on("error", finish);
    server.listen(Number(redirect.port), redirect.hostname, () => openInBrowser(authUrl.toString()));
  });
  const tokenBody = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: identity.clientId,
    code,
    redirect_uri: identity.redirectUri,
    code_verifier: verifier,
  });
  const tokenResponse = await fetchBoundedJson(metadata.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: tokenBody,
  });
  if (typeof tokenResponse.id_token !== "string") throw new Error("OIDC token endpoint did not return an ID token.");
  const claims = await verifyEnterpriseIdToken(tokenResponse.id_token, config!, nonce);
  const email = (claims as OidcClaims & { _nakataEmail?: string })._nakataEmail ?? extractOidcEmail(claims);
  if (config!.scimProvisioning?.required || enterpriseIntegrationsRequired()) {
    if (!email) throw new Error("Inbound SCIM provisioning is required but no email/username claim was returned.");
    const local = checkEnterpriseScimUserProvisioning(email, config!);
    if (!local.ok) throw new Error("Local SCIM provisioning check failed: " + local.detail);
  }
  if (config!.scim?.required) {
    if (!email) throw new Error("Outbound SCIM directory lookup is required but no email/username claim was returned.");
    const scim = await checkScimProvisioning(email, config!);
    if (!scim.ok) throw new Error("Outbound SCIM directory check failed: " + scim.detail);
  }
  saveStoredIdentity({
    version: 1, issuer: identity.issuer, clientId: identity.clientId,
    idToken: tokenResponse.id_token, savedAt: new Date().toISOString(),
  });
  const required = identityRequired(config);
  setEnterpriseIdentityGate(required, true, undefined, claims.exp * 1000 - 30_000, email);
  return {
    configured: true, required, authenticated: true,
    ...(email ? { email } : {}),
    ...(typeof claims.name === "string" ? { displayName: claims.name } : {}),
    expiresAt: new Date(claims.exp * 1000).toISOString(),
  };
}
export function enterpriseSsoLogout(): void {
  const path = identityPath();
  try {
    let stat: Stats | undefined;
    try {
      stat = lstatSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (stat) {
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Refusing to remove an unsafe enterprise identity path.");
      unlinkSync(path);
    }
  } finally {
    let config: EnterpriseIntegrationConfig | null = null;
    try { config = loadEnterpriseIntegrationConfig(); } catch { /* broken config remains fail-closed */ }
    const required = identityRequired(config);
    setEnterpriseIdentityGate(required, false, "Company SSO session was cleared. Run /sso login to continue.");
  }
}
export async function enterpriseSsoStatus(): Promise<EnterpriseIdentityStatus> {
  return refreshEnterpriseIdentityGate();
}
