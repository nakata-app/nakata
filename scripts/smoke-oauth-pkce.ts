#!/usr/bin/env bun

// Smoke test for src/auth/pkce.ts + the PURE parts of src/auth/oauth.ts. 0 coverage
// before this. PKCE is security-critical (a wrong S256 challenge silently breaks the
// OAuth handshake), so computeCodeChallenge is pinned to the RFC 7636 Appendix B test
// vector. Only offline/pure functions are exercised here: pkce primitives,
// loadOAuthConfig (env), isOAuthConfigured (env), and buildAuthorizeUrl (pure URL
// assembly). The network paths (postForm/exchangeCode/refreshAccessToken) are NOT
// touched.

import {
	buildAuthorizeUrl,
	isOAuthConfigured,
	loadOAuthConfig,
} from "../src/auth/oauth.ts";
import {
	base64url,
	computeCodeChallenge,
	generateCodeVerifier,
	generateState,
} from "../src/auth/pkce.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

// RFC 7636 Appendix B canonical PKCE test vector.
const RFC_VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const RFC_CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

const OAUTH_ENV_KEYS = [
	"SVELKA_OAUTH_AUTHORIZE_URL",
	"SVELKA_OAUTH_TOKEN_URL",
	"SVELKA_OAUTH_CLIENT_ID",
	"SVELKA_OAUTH_REDIRECT_URI",
	"SVELKA_OAUTH_SCOPES",
];

function main(): void {
	// ── base64url: URL-safe, unpadded; +→-, /→_, '=' stripped ────────────────────
	check("base64url maps +,/ to -,_ and strips padding", base64url(Buffer.from([0xfb, 0xff])) === "-_8");
	check("base64url('') is empty", base64url(Buffer.from([])) === "");
	const enc = base64url(Buffer.from("any random ASCII payload 0123456789", "utf8"));
	check("base64url output never contains +, / or =", !/[+/=]/.test(enc));

	// ── computeCodeChallenge: RFC 7636 §B vector + invariants ────────────────────
	check("computeCodeChallenge matches the RFC 7636 Appendix B vector", computeCodeChallenge(RFC_VERIFIER) === RFC_CHALLENGE);
	const cc1 = computeCodeChallenge("verifier-x");
	const cc2 = computeCodeChallenge("verifier-x");
	check("computeCodeChallenge is deterministic", cc1 === cc2);
	check("computeCodeChallenge of distinct verifiers differs", computeCodeChallenge("a") !== computeCodeChallenge("b"));
	check("an S256 challenge is 43 base64url chars (SHA-256 → 32 bytes)", computeCodeChallenge("anything").length === 43);

	// ── generateCodeVerifier / generateState: length, charset, uniqueness ────────
	const v1 = generateCodeVerifier();
	check("a code verifier is 43 chars (32 random bytes)", v1.length === 43);
	check("a code verifier is URL-safe", /^[A-Za-z0-9_-]+$/.test(v1));
	const cv1 = generateCodeVerifier();
	const cv2 = generateCodeVerifier();
	check("two code verifiers differ (entropy)", cv1 !== cv2);
	const s1 = generateState();
	check("a state value is 22 chars (16 random bytes)", s1.length === 22);
	check("a state value is URL-safe", /^[A-Za-z0-9_-]+$/.test(s1));
	const st1 = generateState();
	const st2 = generateState();
	check("two state values differ (entropy)", st1 !== st2);

	// ── loadOAuthConfig: empty defaults vs env override ─────────────────────────
	const saved: Record<string, string | undefined> = {};
	for (const k of OAUTH_ENV_KEYS) {
		saved[k] = process.env[k];
		delete process.env[k];
	}
	{
		const c = loadOAuthConfig();
		check("default authorizeUrl is empty when unconfigured", c.authorizeUrl === "");
		check("default tokenUrl is empty when unconfigured", c.tokenUrl === "");
		check("default clientId is nakata-cli", c.clientId === "nakata-cli");
		check("default redirectUri is the loopback callback", c.redirectUri === "http://127.0.0.1:8765/callback");
		check("default scopes split into [inference, offline_access]", JSON.stringify(c.scopes) === JSON.stringify(["inference", "offline_access"]));
	}
	{
		process.env.SVELKA_OAUTH_AUTHORIZE_URL = "https://id.example.com/auth";
		process.env.SVELKA_OAUTH_TOKEN_URL = "https://id.example.com/token";
		process.env.SVELKA_OAUTH_CLIENT_ID = "my-client";
		process.env.SVELKA_OAUTH_SCOPES = "  read   write  ";
		const c = loadOAuthConfig();
		check("env overrides authorizeUrl", c.authorizeUrl === "https://id.example.com/auth");
		check("env overrides clientId", c.clientId === "my-client");
		check("scopes split on whitespace and drop empties", JSON.stringify(c.scopes) === JSON.stringify(["read", "write"]));
	}
		delete process.env.SVELKA_OAUTH_TOKEN_URL; // only AUTHORIZE_URL set now
		check("isOAuthConfigured is false with only the authorize URL", isOAuthConfigured() === false);
		process.env.SVELKA_OAUTH_TOKEN_URL = "https://id.example.com/token";
		check("isOAuthConfigured is true with both URLs set", isOAuthConfigured() === true);
		delete process.env.SVELKA_OAUTH_AUTHORIZE_URL;
		delete process.env.SVELKA_OAUTH_TOKEN_URL;
		check("isOAuthConfigured is false with neither URL set", isOAuthConfigured() === false);

	// ── buildAuthorizeUrl: PKCE params, S256 method, echoed state ────────────────
	{
		process.env.SVELKA_OAUTH_AUTHORIZE_URL = "https://id.example.com/auth";
		process.env.SVELKA_OAUTH_TOKEN_URL = "https://id.example.com/token";
		const config = loadOAuthConfig();
		const { url, state } = buildAuthorizeUrl(config, "CHAL123", "STATE456");
		const p = new URL(url).searchParams;
		check("authorize URL sets response_type=code", p.get("response_type") === "code");
		check("authorize URL carries the client_id", p.get("client_id") === config.clientId);
		check("authorize URL carries the redirect_uri", p.get("redirect_uri") === config.redirectUri);
		check("authorize URL space-joins the scopes", p.get("scope") === config.scopes.join(" "));
		check("authorize URL carries the code_challenge", p.get("code_challenge") === "CHAL123");
		check("authorize URL pins code_challenge_method=S256", p.get("code_challenge_method") === "S256");
		check("authorize URL carries the passed-in state", p.get("state") === "STATE456");
		check("buildAuthorizeUrl echoes the state it used", state === "STATE456");

		// default (generated) state when none is passed
		const gen = buildAuthorizeUrl(config, "C");
		check("a generated state is returned when none is passed", typeof gen.state === "string" && gen.state.length > 0);
		check("the generated state matches the URL's state param", new URL(gen.url).searchParams.get("state") === gen.state);
	}

	// restore env
	for (const k of OAUTH_ENV_KEYS) {
		if (saved[k] === undefined) delete process.env[k];
		else process.env[k] = saved[k];
	}

	console.error(`\nsmoke-oauth-pkce: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
