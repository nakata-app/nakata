// Smoke test for the auth subsystem. PKCE is checked against the RFC 7636 test
// vector; token exchange/refresh and the full loopback login run against an inline
// mock token server on a loopback port (no external network, no real browser).

import { mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildAuthorizeUrl,
	clearTokens,
	computeCodeChallenge,
	exchangeCode,
	generateCodeVerifier,
	getValidAccessToken,
	isExpired,
	loadTokens,
	type OAuthConfig,
	oauthGatewayBaseUrl,
	readStoredAccessToken,
	refreshAccessToken,
	saveTokens,
} from "../src/auth/index.ts";
import { loginWithLoopback } from "../src/auth/login.ts";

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

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const s = createNetServer();
		s.on("error", reject);
		s.listen(0, "127.0.0.1", () => {
			const addr = s.address();
			const port = typeof addr === "object" && addr ? addr.port : 0;
			s.close(() => resolve(port));
		});
	});
}

function startTokenServer(port: number): Promise<{ close: () => void }> {
	return new Promise((resolve) => {
		const srv = createServer((req, res) => {
			if (req.method === "POST" && (req.url ?? "").startsWith("/token")) {
				let body = "";
				req.on("data", (c) => (body += c));
				req.on("end", () => {
					const params = new URLSearchParams(body);
					const grant = params.get("grant_type");
					res.writeHead(200, { "Content-Type": "application/json" });
					if (grant === "authorization_code") {
						const hasVerifier = !!params.get("code_verifier");
						res.end(JSON.stringify({
							access_token: hasVerifier ? "TEST_AUTH_TOKEN_DO_NOT_USE_IN_PRODUCTION" : "TEST_NO_VERIFY_TOKEN_DO_NOT_USE_IN_PRODUCTION",
							refresh_token: "RT-1",
							expires_in: 3600,
							token_type: "Bearer",
						}));
					} else if (grant === "refresh_token") {
						res.end(JSON.stringify({ access_token: "AT-refreshed", refresh_token: "RT-2", expires_in: 3600 }));
					} else {
						res.end("{}");
					}
				});
				return;
			}
			res.writeHead(404);
			res.end();
		});
		srv.listen(port, "127.0.0.1", () => resolve({ close: () => srv.close() }));
	});
}

const NOW = 1_700_000_000_000;

async function main(): Promise<void> {
	// ── 1. PKCE (RFC 7636 Appendix B vector) ────────────────────────────────────
	console.error("[1] PKCE");
	const RFC_VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
	const RFC_CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
	check("S256 challenge matches RFC 7636 vector", computeCodeChallenge(RFC_VERIFIER) === RFC_CHALLENGE);
	check("verifier is 43 base64url chars", /^[A-Za-z0-9_-]{43}$/.test(generateCodeVerifier()));
	const v1 = generateCodeVerifier();
	const v2 = generateCodeVerifier();
	check("two verifiers differ", v1 !== v2);

	// ── 2. authorize URL ────────────────────────────────────────────────────────
	console.error("[2] buildAuthorizeUrl");
	const cfg: OAuthConfig = {
		authorizeUrl: "https://auth.example/authorize",
		tokenUrl: "https://auth.example/token",
		clientId: "cid",
		redirectUri: "http://127.0.0.1:9/cb",
		scopes: ["inference", "offline_access"],
	};
	check(
		"nakata.app OAuth automatically selects the inference gateway",
		oauthGatewayBaseUrl({ ...cfg, authorizeUrl: "https://nakata.app/cli-authorize", tokenUrl: "https://nakata.app/cli-token" }) === "https://nakata.app/cli-v1",
	);
	check(
		"lookalike OAuth hosts cannot activate the nakata.app gateway",
		oauthGatewayBaseUrl({ ...cfg, authorizeUrl: "https://nakata.app.evil.test/cli-authorize" }) === undefined,
	);
	check(
		"insecure or custom-port nakata origins cannot activate the gateway",
		oauthGatewayBaseUrl({ ...cfg, authorizeUrl: "http://nakata.app/cli-authorize", tokenUrl: "https://nakata.app/cli-token" }) === undefined &&
			oauthGatewayBaseUrl({ ...cfg, authorizeUrl: "https://nakata.app:8443/cli-authorize", tokenUrl: "https://nakata.app/cli-token" }) === undefined,
	);
	check(
		"foreign token origin cannot activate the nakata gateway",
		oauthGatewayBaseUrl({ ...cfg, authorizeUrl: "https://nakata.app/cli-authorize" }) === undefined,
	);
	{
		const { url, state } = buildAuthorizeUrl(cfg, "CHALLENGE", "STATE123");
		const u = new URL(url);
		check("response_type=code", u.searchParams.get("response_type") === "code");
		check("S256 method", u.searchParams.get("code_challenge_method") === "S256");
		check("challenge carried", u.searchParams.get("code_challenge") === "CHALLENGE");
		check("state carried + returned", u.searchParams.get("state") === "STATE123" && state === "STATE123");
		check("scope space-joined", u.searchParams.get("scope") === "inference offline_access");
		check("client_id + redirect carried", u.searchParams.get("client_id") === "cid" && u.searchParams.get("redirect_uri") === "http://127.0.0.1:9/cb");
	}

	// ── 3. token store ──────────────────────────────────────────────────────────
	console.error("[3] token store");
	{
		const home = mkdtempSync(join(tmpdir(), "svelka-auth-"));
		try {
			saveTokens({ access_token: "AT", refresh_token: "RT", expires_at: 0 }, home);
			check("save/load roundtrip", loadTokens(home)?.access_token === "AT");
			check("sync readStoredAccessToken", readStoredAccessToken(home) === "AT");
			const mode = statSync(join(home, ".svelka", "auth.json")).mode & 0o777;
			check("auth.json is 0600", mode === 0o600);

			check("not expired when far future", !isExpired({ access_token: "x", expires_at: NOW + 10_000_000 }, NOW));
			check("expired within skew window", isExpired({ access_token: "x", expires_at: NOW + 1_000 }, NOW));
			check("expires_at 0 = never expires", !isExpired({ access_token: "x", expires_at: 0 }, NOW));

			// expired → refresh via injected refresher
			saveTokens({ access_token: "OLD", refresh_token: "RT", expires_at: NOW - 1 }, home);
			const got = await getValidAccessToken({
				home,
				now: NOW,
				refresh: async () => ({ access_token: "NEW", refresh_token: "RT2", expires_in: 3600 }),
			});
			check("expired token is refreshed", got === "NEW");
			check("refreshed token persisted", loadTokens(home)?.access_token === "NEW");

			// expired + no refresh_token → stale returned (let API surface 401)
			saveTokens({ access_token: "STALE", expires_at: NOW - 1 }, home);
			check("expired + no refresh → stale", (await getValidAccessToken({ home, now: NOW })) === "STALE");

			clearTokens(home);
			check("clearTokens removes the file", loadTokens(home) === null);
			check("readStoredAccessToken null when absent", readStoredAccessToken(home) === null);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	}

	// ── 4. exchange + refresh against a mock token endpoint ─────────────────────
	console.error("[4] token endpoint round-trip");
	{
		const port = await freePort();
		const srv = await startTokenServer(port);
		try {
			const tcfg: OAuthConfig = { ...cfg, tokenUrl: `http://127.0.0.1:${port}/token` };
			const ex = await exchangeCode(tcfg, "CODE", "VERIFIER");
			check("exchangeCode returns access_token (verifier sent)", ex.access_token === "TEST_AUTH_TOKEN_DO_NOT_USE_IN_PRODUCTION");
			check("exchangeCode returns refresh_token", ex.refresh_token === "RT-1");
			const rf = await refreshAccessToken(tcfg, "RT-1");
			check("refreshAccessToken returns a fresh token", rf.access_token === "AT-refreshed");
		} finally {
			srv.close();
		}
	}

	// ── 4b. token-endpoint error body must NOT leak secrets into the error message ─
	console.error("[4b] error-body secret gating");
	{
		const port = await freePort();
		const SECRET = "RT-LEAKED-SECRET-9f3a";
		const srv = createServer((_req, res) => {
			res.writeHead(400, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "invalid_grant", submitted_token: SECRET }));
		});
		await new Promise<void>((r) => srv.listen(port, "127.0.0.1", () => r()));
		const ecfg: OAuthConfig = { ...cfg, tokenUrl: `http://127.0.0.1:${port}/token` };
		const prev = process.env.SVELKA_AUTH_DEBUG;
		try {
			delete process.env.SVELKA_AUTH_DEBUG;
			let msg = "";
			try {
				await refreshAccessToken(ecfg, "RT-1");
			} catch (e) {
				msg = e instanceof Error ? e.message : String(e);
			}
			check("error-body secret is NOT in the thrown message by default", msg.length > 0 && !msg.includes(SECRET));
			check("default error still reports the HTTP status", msg.includes("400"));

			process.env.SVELKA_AUTH_DEBUG = "1";
			let dbg = "";
			try {
				await refreshAccessToken(ecfg, "RT-1");
			} catch (e) {
				dbg = e instanceof Error ? e.message : String(e);
			}
			check("SVELKA_AUTH_DEBUG=1 surfaces the response body for debugging", dbg.includes(SECRET));
		} finally {
			if (prev === undefined) delete process.env.SVELKA_AUTH_DEBUG;
			else process.env.SVELKA_AUTH_DEBUG = prev;
			srv.close();
		}
	}

	// ── 5. full loopback login (server + state validation + exchange + store) ───
	console.error("[5] loopback login end-to-end");
	{
		const tokenPort = await freePort();
		const srv = await startTokenServer(tokenPort);
		const home = mkdtempSync(join(tmpdir(), "svelka-login-"));
		try {
			const cbPort = await freePort();
			const lcfg: OAuthConfig = {
				authorizeUrl: "https://auth.example/authorize",
				tokenUrl: `http://127.0.0.1:${tokenPort}/token`,
				clientId: "cid",
				redirectUri: `http://127.0.0.1:${cbPort}/callback`,
				scopes: ["inference"],
			};
			const stored = await loginWithLoopback(lcfg, {
				home,
				gatewayBaseUrl: "https://nakata.app/cli-v1",
				timeoutMs: 8000,
				openBrowser: (authUrl) => {
					const u = new URL(authUrl);
					const state = u.searchParams.get("state") ?? "";
					setTimeout(() => {
						void fetch(`http://127.0.0.1:${cbPort}/callback?code=AUTHCODE&state=${encodeURIComponent(state)}`).catch(() => {});
					}, 30);
				},
			});
			check("login completes and returns stored tokens", stored.access_token === "TEST_AUTH_TOKEN_DO_NOT_USE_IN_PRODUCTION");
			check("login persisted tokens to home", loadTokens(home)?.access_token === "TEST_AUTH_TOKEN_DO_NOT_USE_IN_PRODUCTION");
			check("gateway login persisted its inference endpoint", loadTokens(home)?.gateway_base_url === "https://nakata.app/cli-v1");
			check("login token has expiry set", (loadTokens(home)?.expires_at ?? 0) > 0);

			// CSRF: a callback with the wrong state must be rejected.
			const cbPort2 = await freePort();
			let rejected = false;
			try {
				await loginWithLoopback(
					{ ...lcfg, redirectUri: `http://127.0.0.1:${cbPort2}/callback` },
					{
						home,
						timeoutMs: 8000,
						openBrowser: () => {
							setTimeout(() => {
								void fetch(`http://127.0.0.1:${cbPort2}/callback?code=X&state=WRONGSTATE`).catch(() => {});
							}, 30);
						},
					},
				);
			} catch {
				rejected = true;
			}
			check("login rejects a state mismatch (CSRF)", rejected);

			// A non-loopback redirect host must be rejected (no server bound).
			let loopbackRejected = false;
			try {
				await loginWithLoopback(
					{ ...lcfg, redirectUri: "http://0.0.0.0:8765/callback" },
					{ home, timeoutMs: 2000, openBrowser: () => {} },
				);
			} catch (e) {
				loopbackRejected = e instanceof Error && e.message.includes("loopback");
			}
			check("login rejects a non-loopback redirect host", loopbackRejected);
		} finally {
			srv.close();
			rmSync(home, { recursive: true, force: true });
		}
	}

	console.error(`\nsmoke-auth: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
	console.error("smoke-auth crashed:", e);
	process.exit(1);
});
