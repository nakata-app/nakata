import { afterEach, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EnterpriseIntegrationConfig } from "./enterprise-integrations.ts";
import {
	enterpriseSsoLogout,
	extractOidcEmail,
	isOidcEmailDomainAllowed,
	parseJwt,
	refreshEnterpriseIdentityGate,
	safeTokenEqual,
	verifyEnterpriseIdToken,
} from "./enterprise-oidc.ts";

const originalFetch = globalThis.fetch;
const savedEnv = {
	NAKATA_RUNTIME_HOME: process.env.NAKATA_RUNTIME_HOME,
	NAKATA_ENTERPRISE_INTEGRATIONS_FILE: process.env.NAKATA_ENTERPRISE_INTEGRATIONS_FILE,
	NAKATA_ENTERPRISE_INTEGRATIONS_SHA256: process.env.NAKATA_ENTERPRISE_INTEGRATIONS_SHA256,
	NAKATA_ENTERPRISE_INTEGRATIONS_REQUIRED: process.env.NAKATA_ENTERPRISE_INTEGRATIONS_REQUIRED,
};
const tempDirs: string[] = [];

afterEach(() => {
	globalThis.fetch = originalFetch;
	for (const [key, value] of Object.entries(savedEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

function createTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function encodeBase64urlJson(value: unknown): string {
	return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

describe("parseJwt strict canonical base64url", () => {
	const validHeader = encodeBase64urlJson({ alg: "RS256", kid: "k1" });
	const validPayload = encodeBase64urlJson({ sub: "user-1", iss: "https://idp.corp.test" });
	const validSig = Buffer.from("signature-bytes-1234", "utf8").toString("base64url");

	test("accepts a canonical 3-segment JWT", () => {
		const parsed = parseJwt(`${validHeader}.${validPayload}.${validSig}`);
		expect(parsed.header.alg).toBe("RS256");
		expect(parsed.claims.sub).toBe("user-1");
		expect(parsed.signed).toBe(`${validHeader}.${validPayload}`);
		expect(parsed.signature.equals(Buffer.from("signature-bytes-1234", "utf8"))).toBe(true);
	});

	test("rejects base64 padding '=' in header, payload, or signature", () => {
		expect(() => parseJwt(`${validHeader}=.${validPayload}.${validSig}`)).toThrow("invalid compact representation");
		expect(() => parseJwt(`${validHeader}.${validPayload}==.${validSig}`)).toThrow("invalid compact representation");
		expect(() => parseJwt(`${validHeader}.${validPayload}.${validSig}=`)).toThrow("invalid compact representation");
	});

	test("rejects whitespace and non-base64url characters", () => {
		expect(() => parseJwt(` ${validHeader}.${validPayload}.${validSig}`)).toThrow("invalid compact representation");
		expect(() => parseJwt(`${validHeader}.${validPayload}\n.${validSig}`)).toThrow("invalid compact representation");
		expect(() => parseJwt(`${validHeader}.${validPayload}.${validSig.slice(0, -1)}+`)).toThrow("invalid compact representation");
		expect(() => parseJwt(`${validHeader}.${validPayload}.${validSig.slice(0, -1)}/`)).toThrow("invalid compact representation");
		expect(() => parseJwt(`${validHeader}.${validPayload}.bad!sig`)).toThrow("invalid compact representation");
	});

	test("rejects impossible base64url remainder length and non-canonical trailing pad bits", () => {
		expect(() => parseJwt(`${validHeader}.${validPayload}.abcde`)).toThrow("invalid base64url segment length");
		// "AB" decodes to 0x00 (top 8 bits of 000000 000001), trailing 4 bits non-zero -> canonical is "AA"
		expect(() => parseJwt(`${validHeader}.${validPayload}.AB`)).toThrow("non-canonical base64url");
	});

	test("rejects tokens exceeding 64KB size limit", () => {
		const huge = `${validHeader}.${"a".repeat(65 * 1024)}.${validSig}`;
		expect(() => parseJwt(huge)).toThrow("exceeds the configured size limit");
	});

	test("rejects malformed segment counts and non-object JSON segments", () => {
		expect(() => parseJwt(`${validHeader}.${validPayload}`)).toThrow("invalid compact representation");
		expect(() => parseJwt(`${validHeader}.${validPayload}.${validSig}.extra`)).toThrow("invalid compact representation");
		expect(() => parseJwt(`${validHeader}..${validSig}`)).toThrow("invalid compact representation");

		const arraySeg = encodeBase64urlJson(["not", "an", "object"]);
		const nullSeg = encodeBase64urlJson(null);
		expect(() => parseJwt(`${arraySeg}.${validPayload}.${validSig}`)).toThrow("invalid JSON segment");
		expect(() => parseJwt(`${validHeader}.${nullSeg}.${validSig}`)).toThrow("invalid JSON segment");
	});
});

describe("extractOidcEmail & isOidcEmailDomainAllowed", () => {
	test("extracts valid email and normalizes case, falling back to preferred_username and upn", () => {
		expect(extractOidcEmail({ email: "Alice@Corp.COM", email_verified: true })).toBe("alice@corp.com");
		expect(extractOidcEmail({ email: "Bob@Corp.COM" })).toBe("bob@corp.com");
		expect(extractOidcEmail({ preferred_username: "Carol@Corp.COM" })).toBe("carol@corp.com");
		expect(extractOidcEmail({ upn: "Dave@Corp.COM" })).toBe("dave@corp.com");
	});

	test("rejects double-@ domain spoofing and empty local/domain parts", () => {
		expect(extractOidcEmail({ email: "attacker@evil.com@corp.com" })).toBeUndefined();
		expect(extractOidcEmail({ email: "@corp.com" })).toBeUndefined();
		expect(extractOidcEmail({ email: "user@" })).toBeUndefined();
		expect(extractOidcEmail({ email: "plain-username" })).toBeUndefined();
		expect(extractOidcEmail({ email: "user@.corp.com" })).toBeUndefined();
		expect(extractOidcEmail({ email: "user@corp..com" })).toBeUndefined();
	});

	test("rejects emails with whitespace, control chars, or length exceeding 320 chars", () => {
		expect(extractOidcEmail({ email: " user@corp.com" })).toBeUndefined();
		expect(extractOidcEmail({ email: "user @corp.com" })).toBeUndefined();
		expect(extractOidcEmail({ email: "user@corp.com\n" })).toBeUndefined();
		expect(extractOidcEmail({ email: "user@corp.com\x00" })).toBeUndefined();

		const tooLong = `${"a".repeat(312)}@corp.com`;
		expect(tooLong.length).toBe(321);
		expect(extractOidcEmail({ email: tooLong })).toBeUndefined();

		const exactMax = `${"a".repeat(311)}@corp.com`;
		expect(exactMax.length).toBe(320);
		expect(extractOidcEmail({ email: exactMax })).toBe(exactMax);
	});

	test("refuses claims.email when email_verified is explicitly false", () => {
		expect(extractOidcEmail({ email: "unverified@corp.com", email_verified: false })).toBeUndefined();
		expect(
			extractOidcEmail({
				email: "unverified@corp.com",
				email_verified: false,
				upn: "verified-upn@corp.com",
			}),
		).toBe("verified-upn@corp.com");
	});

	test("isOidcEmailDomainAllowed enforces exact domain equality and blocks spoofing", () => {
		expect(isOidcEmailDomainAllowed("Alice@Corp.COM", [" corp.com "])).toBe(true);
		expect(isOidcEmailDomainAllowed("attacker@evil.com@corp.com", ["corp.com"])).toBe(false);
		expect(isOidcEmailDomainAllowed("user@evilcorp.com", ["corp.com"])).toBe(false);
		expect(isOidcEmailDomainAllowed("user@sub.corp.com", ["corp.com"])).toBe(false);
		expect(isOidcEmailDomainAllowed("user@corp.com\n", ["corp.com"])).toBe(false);
		expect(isOidcEmailDomainAllowed("user@corp.com", [])).toBe(false);
		expect(isOidcEmailDomainAllowed("user@corp.com", ["   "])).toBe(false);
	});
});

describe("safeTokenEqual", () => {
	test("compares equal, unequal-same-length, and different-length tokens without throwing", () => {
		expect(safeTokenEqual("nonce-abcdef-123456", "nonce-abcdef-123456")).toBe(true);
		expect(safeTokenEqual("", "")).toBe(true);
		expect(safeTokenEqual("nonce-abcdef-123456", "nonce-abcdef-123457")).toBe(false);
		expect(safeTokenEqual("short", "much-longer-token-value")).toBe(false);
		expect(safeTokenEqual("a".repeat(64), "a".repeat(63))).toBe(false);
	});
});

describe("verifyEnterpriseIdToken offline RS256 verification", () => {
	const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
	const jwk = { ...publicKey.export({ format: "jwk" }), kid: "hardening-kid-1", use: "sig", alg: "RS256" };
	const issuer = "https://idp.corp.test/v2";
	const baseConfig: EnterpriseIntegrationConfig = {
		version: 1,
		identity: {
			kind: "oidc",
			required: true,
			issuer,
			clientId: "nakata-cli-enterprise",
			redirectUri: "http://127.0.0.1:43123/callback",
			allowedTenants: ["tenant-corp"],
			allowedGroups: ["eng-staff"],
			allowedEmailDomains: ["corp.com"],
			requiredAmr: ["pwd", "mfa"],
		},
	};

	function installOfflineOidcFetch(keys: unknown[] = [jwk]): void {
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
			if (url.href === `${issuer}/.well-known/openid-configuration`) {
				return jsonResponse({
					issuer,
					authorization_endpoint: "https://idp.corp.test/oauth2/authorize",
					token_endpoint: "https://idp.corp.test/oauth2/token",
					jwks_uri: "https://idp.corp.test/oauth2/jwks",
				});
			}
			if (url.href === "https://idp.corp.test/oauth2/jwks") {
				return jsonResponse({ keys });
			}
			return jsonResponse({ error: "not_found" }, 404);
		}) as unknown as typeof fetch;
	}

	function makeSignedIdToken(claimOverrides: Record<string, unknown> = {}, headerOverrides: Record<string, unknown> = {}): string {
		const now = Math.floor(Date.now() / 1000);
		const header = encodeBase64urlJson({ alg: "RS256", typ: "JWT", kid: "hardening-kid-1", ...headerOverrides });
		const payload = encodeBase64urlJson({
			iss: issuer,
			aud: "nakata-cli-enterprise",
			sub: "user-sub-001",
			iat: now - 5,
			exp: now + 3600,
			nonce: "nonce-0123456789abcdef",
			tid: "tenant-corp",
			groups: ["eng-staff"],
			email: "alice@corp.com",
			email_verified: true,
			amr: ["pwd", "mfa"],
			name: "Alice Corp",
			...claimOverrides,
		});
		const signingInput = `${header}.${payload}`;
		const signature = sign("RSA-SHA256", Buffer.from(signingInput, "utf8"), privateKey).toString("base64url");
		return `${signingInput}.${signature}`;
	}

	test("accepts a valid RS256 ID token with matching nonce and verified corporate email", async () => {
		installOfflineOidcFetch();
		const token = makeSignedIdToken();
		const claims = await verifyEnterpriseIdToken(token, baseConfig, "nonce-0123456789abcdef");
		expect(claims.sub).toBe("user-sub-001");
		expect(claims.email).toBe("alice@corp.com");
	});

	test("rejects double-@ spoofed email even with a valid RS256 signature", async () => {
		installOfflineOidcFetch();
		const token = makeSignedIdToken({ email: "attacker@evil.com@corp.com" });
		await expect(verifyEnterpriseIdToken(token, baseConfig, "nonce-0123456789abcdef")).rejects.toThrow("email domain is not approved");
	});

	test("rejects unverified email (email_verified: false) when allowedEmailDomains is configured", async () => {
		installOfflineOidcFetch();
		const token = makeSignedIdToken({ email: "alice@corp.com", email_verified: false });
		await expect(verifyEnterpriseIdToken(token, baseConfig, "nonce-0123456789abcdef")).rejects.toThrow("email domain is not approved");
	});

	test("rejects subdomain and suffix-collision email domains", async () => {
		installOfflineOidcFetch();
		const subToken = makeSignedIdToken({ email: "alice@sub.corp.com" });
		await expect(verifyEnterpriseIdToken(subToken, baseConfig, "nonce-0123456789abcdef")).rejects.toThrow("email domain is not approved");

		const suffixToken = makeSignedIdToken({ email: "alice@evilcorp.com" });
		await expect(verifyEnterpriseIdToken(suffixToken, baseConfig, "nonce-0123456789abcdef")).rejects.toThrow("email domain is not approved");
	});

	test("rejects non-canonical padded JWT before signature acceptance", async () => {
		installOfflineOidcFetch();
		const token = `${makeSignedIdToken()}=`;
		await expect(verifyEnterpriseIdToken(token, baseConfig, "nonce-0123456789abcdef")).rejects.toThrow("invalid compact representation");
	});

	test("rejects wrong nonce and short/missing nonce", async () => {
		installOfflineOidcFetch();
		const token = makeSignedIdToken();
		await expect(verifyEnterpriseIdToken(token, baseConfig, "nonce-wrong-value-9999")).rejects.toThrow("nonce validation failed");

		const shortNonce = makeSignedIdToken({ nonce: "short" });
		await expect(verifyEnterpriseIdToken(shortNonce, baseConfig)).rejects.toThrow("nonce claim is missing");
	});

	test("rejects weak (<2048-bit) RSA signing keys from JWKS", async () => {
		const weak = generateKeyPairSync("rsa", { modulusLength: 1024 });
		const weakJwk = { ...weak.publicKey.export({ format: "jwk" }), kid: "weak-kid", use: "sig", alg: "RS256" };
		installOfflineOidcFetch([weakJwk]);
		const now = Math.floor(Date.now() / 1000);
		const header = encodeBase64urlJson({ alg: "RS256", kid: "weak-kid" });
		const payload = encodeBase64urlJson({
			iss: issuer,
			aud: "nakata-cli-enterprise",
			sub: "user-1",
			iat: now - 5,
			exp: now + 600,
			nonce: "nonce-0123456789abcdef",
		});
		const sig = sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), weak.privateKey).toString("base64url");
		await expect(verifyEnterpriseIdToken(`${header}.${payload}.${sig}`, baseConfig)).rejects.toThrow("weaker than the 2048-bit minimum");
	});
});

describe("symlink-safe stored identity & enterpriseSsoLogout", () => {
	test("enterpriseSsoLogout refuses dangling symlinks, live symlinks, and directories", () => {
		const home = createTempDir("nk-oidc-logout-");
		process.env.NAKATA_RUNTIME_HOME = home;
		delete process.env.NAKATA_ENTERPRISE_INTEGRATIONS_FILE;
		delete process.env.NAKATA_ENTERPRISE_INTEGRATIONS_SHA256;
		delete process.env.NAKATA_ENTERPRISE_INTEGRATIONS_REQUIRED;

		const stateDir = join(home, ".svelka");
		mkdirSync(stateDir, { recursive: true, mode: 0o700 });
		const idFile = join(stateDir, "enterprise-identity.json");

		// Missing file -> clean no-op
		expect(() => enterpriseSsoLogout()).not.toThrow();

		// Dangling symlink -> caught via lstatSync directly and refused
		symlinkSync(join(home, "does-not-exist.json"), idFile);
		expect(() => enterpriseSsoLogout()).toThrow("unsafe enterprise identity path");
		expect(lstatSync(idFile).isSymbolicLink()).toBe(true);

		// Live symlink -> refused without touching target
		rmSync(idFile);
		const victim = join(home, "victim.json");
		writeFileSync(victim, "preserve-me");
		symlinkSync(victim, idFile);
		expect(() => enterpriseSsoLogout()).toThrow("unsafe enterprise identity path");
		expect(readFileSync(victim, "utf8")).toBe("preserve-me");

		// Directory -> refused
		rmSync(idFile);
		mkdirSync(idFile);
		expect(() => enterpriseSsoLogout()).toThrow("unsafe enterprise identity path");

		// Regular file -> removed cleanly
		rmSync(idFile, { recursive: true, force: true });
		writeFileSync(idFile, "{}", { mode: 0o600 });
		expect(() => enterpriseSsoLogout()).not.toThrow();
		expect(() => lstatSync(idFile)).toThrow();
	});

	test("readStoredIdentity (via refreshEnterpriseIdentityGate) ignores symlinked and group/world-readable identity files", async () => {
		const home = createTempDir("nk-oidc-read-");
		process.env.NAKATA_RUNTIME_HOME = home;
		delete process.env.NAKATA_ENTERPRISE_INTEGRATIONS_REQUIRED;

		const configPath = join(home, "integrations.json");
		const cfg: EnterpriseIntegrationConfig = {
			version: 1,
			identity: {
				kind: "oidc",
				required: false,
				issuer: "https://idp.corp.test",
				clientId: "nakata-client",
				redirectUri: "http://127.0.0.1:43123/callback",
			},
		};
		const cfgRaw = JSON.stringify(cfg);
		writeFileSync(configPath, cfgRaw, { mode: 0o600 });
		chmodSync(configPath, 0o600);
		process.env.NAKATA_ENTERPRISE_INTEGRATIONS_FILE = configPath;
		process.env.NAKATA_ENTERPRISE_INTEGRATIONS_SHA256 = createHash("sha256").update(cfgRaw).digest("hex");

		// Ensure fetch is never even invoked when stored identity is rejected
		let fetchCalls = 0;
		globalThis.fetch = (async () => {
			fetchCalls++;
			return jsonResponse({}, 500);
		}) as unknown as typeof fetch;

		const stateDir = join(home, ".svelka");
		mkdirSync(stateDir, { recursive: true, mode: 0o700 });
		const idFile = join(stateDir, "enterprise-identity.json");
		const storedDoc = JSON.stringify({
			version: 1,
			issuer: "https://idp.corp.test",
			clientId: "nakata-client",
			idToken: "a.b.c",
			savedAt: new Date().toISOString(),
		});

		// Case 1: Symlink to valid-looking stored identity
		const target = join(home, "outside.json");
		writeFileSync(target, storedDoc, { mode: 0o600 });
		chmodSync(target, 0o600);
		symlinkSync(target, idFile);
		const symlinkStatus = await refreshEnterpriseIdentityGate();
		expect(symlinkStatus.authenticated).toBe(false);
		expect(symlinkStatus.reason).toContain("/sso login");
		expect(fetchCalls).toBe(0);

		// Case 2: World-readable (0o644) regular file rejected
		rmSync(idFile);
		writeFileSync(idFile, storedDoc, { mode: 0o644 });
		chmodSync(idFile, 0o644);
		const permStatus = await refreshEnterpriseIdentityGate();
		expect(permStatus.authenticated).toBe(false);
		expect(permStatus.reason).toContain("/sso login");
		expect(fetchCalls).toBe(0);

		// Case 3: Oversized stored identity (> MAX_ID_TOKEN_CHARS + 4096) rejected before reading/verifying
		writeFileSync(
			idFile,
			JSON.stringify({
				version: 1,
				issuer: "https://idp.corp.test",
				clientId: "nakata-client",
				idToken: "a".repeat(70 * 1024),
				savedAt: new Date().toISOString(),
			}),
			{ mode: 0o600 },
		);
		chmodSync(idFile, 0o600);
		const oversizedStatus = await refreshEnterpriseIdentityGate();
		expect(oversizedStatus.authenticated).toBe(false);
		expect(oversizedStatus.reason).toContain("/sso login");
		expect(fetchCalls).toBe(0);
	});

	test("refreshEnterpriseIdentityGate authenticates a valid owner-only (0o600) stored RS256 identity offline", async () => {
		const home = createTempDir("nk-oidc-valid-stored-");
		process.env.NAKATA_RUNTIME_HOME = home;
		delete process.env.NAKATA_ENTERPRISE_INTEGRATIONS_REQUIRED;

		const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
		const jwk = { ...publicKey.export({ format: "jwk" }), kid: "stored-kid-1", use: "sig", alg: "RS256" };
		const issuer = "https://idp.stored.test";
		const cfg: EnterpriseIntegrationConfig = {
			version: 1,
			identity: {
				kind: "oidc",
				required: false,
				issuer,
				clientId: "nakata-client",
				redirectUri: "http://127.0.0.1:43123/callback",
				allowedEmailDomains: ["corp.com"],
			},
		};
		const configPath = join(home, "integrations.json");
		const cfgRaw = JSON.stringify(cfg);
		writeFileSync(configPath, cfgRaw, { mode: 0o600 });
		chmodSync(configPath, 0o600);
		process.env.NAKATA_ENTERPRISE_INTEGRATIONS_FILE = configPath;
		process.env.NAKATA_ENTERPRISE_INTEGRATIONS_SHA256 = createHash("sha256").update(cfgRaw).digest("hex");

		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
			if (url.href === `${issuer}/.well-known/openid-configuration`) {
				return jsonResponse({
					issuer,
					authorization_endpoint: `${issuer}/authorize`,
					token_endpoint: `${issuer}/token`,
					jwks_uri: `${issuer}/jwks`,
				});
			}
			if (url.href === `${issuer}/jwks`) return jsonResponse({ keys: [jwk] });
			return jsonResponse({}, 404);
		}) as unknown as typeof fetch;

		const now = Math.floor(Date.now() / 1000);
		const header = encodeBase64urlJson({ alg: "RS256", kid: "stored-kid-1" });
		const payload = encodeBase64urlJson({
			iss: issuer,
			aud: "nakata-client",
			sub: "stored-user-1",
			iat: now - 5,
			exp: now + 3600,
			nonce: "stored-nonce-0123456789",
			email: "Stored.User@Corp.COM",
			email_verified: true,
			name: "Stored User",
		});
		const sig = sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), privateKey).toString("base64url");
		const idToken = `${header}.${payload}.${sig}`;

		const stateDir = join(home, ".svelka");
		mkdirSync(stateDir, { recursive: true, mode: 0o700 });
		const idFile = join(stateDir, "enterprise-identity.json");
		writeFileSync(
			idFile,
			JSON.stringify({
				version: 1,
				issuer,
				clientId: "nakata-client",
				idToken,
				savedAt: new Date().toISOString(),
			}),
			{ mode: 0o600 },
		);
		chmodSync(idFile, 0o600);

		const status = await refreshEnterpriseIdentityGate();
		expect(status.authenticated).toBe(true);
		expect(status.email).toBe("stored.user@corp.com");
		expect(status.displayName).toBe("Stored User");
	});
});
