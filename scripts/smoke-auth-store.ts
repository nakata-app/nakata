#!/usr/bin/env bun

// Smoke test for src/auth/store.ts: OAuth token persistence + expiry/refresh.
// Fully hermetic: `home` (storage root), `now` (clock), and `refresh` (network)
// are all injectable, so each case uses a throwaway temp dir and a fixed clock,
// no real ~/.svelka, no network. 0 coverage before this. Every pinned value was
// captured with a bun probe first, then frozen. Pins: fromTokenResponse maps
// expires_in to an absolute expires_at (0 when absent); save/load round-trips and
// the file is written 0600; load returns null for missing/corrupt/empty-token
// files; clearTokens removes it; isExpired honours the 60s skew and treats
// expires_at 0 as non-expiring; getValidAccessToken returns null with no tokens,
// the token untouched when fresh, refreshes+persists when expired, keeps the old
// refresh_token if the response omits one, and returns the stale token (not null)
// when refresh fails.
//
// NOTE: the refresh-failure case writes a one-line warning to stderr by design.

import { existsSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
	clearTokens,
	fromTokenResponse,
	getValidAccessToken,
	isExpired,
	loadTokens,
	readStoredAccessToken,
	readStoredGatewayBaseUrl,
	type StoredTokens,
	saveTokens,
} from "../src/auth/store.ts";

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
const eq = (a: unknown, b: unknown): boolean => isDeepStrictEqual(a, b);
const home = (): string => mkdtempSync(join(tmpdir(), "auth-"));
const authFile = (h: string): string => join(h, ".svelka", "auth.json");

async function main(): Promise<void> {
	// ── fromTokenResponse: expires_in -> absolute expires_at ─────────────────
	{
		const t = fromTokenResponse({ access_token: "a", refresh_token: "r", expires_in: 3600, token_type: "Bearer", scope: "s" } as never, 1000);
		check("fromTokenResponse computes absolute expires_at", t.expires_at === 1000 + 3600 * 1000);
		check("fromTokenResponse carries token fields", t.access_token === "a" && t.refresh_token === "r" && t.token_type === "Bearer" && t.scope === "s");
		check("fromTokenResponse uses expires_at 0 when no expires_in", fromTokenResponse({ access_token: "a" } as never, 1000).expires_at === 0);
	}

	// ── save/load round-trip + 0600 perms ────────────────────────────────────
	{
		const h = home();
		const t: StoredTokens = { access_token: "tok", refresh_token: "rt", expires_at: 5000 };
		saveTokens(t, h);
		check("saved tokens load back identically", eq(loadTokens(h), t));
		if (process.platform !== "win32") {
			check("auth file is written with 0600 perms", (statSync(authFile(h)).mode & 0o777) === 0o600);
		} else {
			check("auth file is written with 0600 perms (skipped on win)", true);
		}
		check("readStoredAccessToken returns the access token", readStoredAccessToken(h) === "tok");
	}
	{
		// A bare pst_ access token must NOT auto-migrate into the nakata.app
		// gateway: the old inference silently flipped every signed-in account into
		// "account gateway" mode on every run (store.ts readStoredGatewayBaseUrl).
		// Only an explicitly stamped gateway_base_url opts in.
		const h = home();
		saveTokens({ access_token: "pst_legacy", expires_at: 0 }, h);
		check(
			"bare pst token does NOT auto-infer the account gateway",
			readStoredGatewayBaseUrl(h) === null,
		);
		// An explicit stamp is honoured verbatim.
		saveTokens(
			{ access_token: "pst_legacy", expires_at: 0, gateway_base_url: "https://nakata.app/cli-v1" },
			h,
		);
		check(
			"explicitly stamped gateway_base_url is returned",
			readStoredGatewayBaseUrl(h) === "https://nakata.app/cli-v1",
		);
	}
		check("loadTokens of a missing file is null", loadTokens(home()) === null);
		check("readStoredAccessToken of a missing file is null", readStoredAccessToken(home()) === null);
	{
		const h = home();
		mkdirSync(join(h, ".svelka"), { recursive: true });
		writeFileSync(authFile(h), "{not valid json");
		check("loadTokens of corrupt JSON is null (no throw)", loadTokens(h) === null);
	}
	{
		const h = home();
		mkdirSync(join(h, ".svelka"), { recursive: true });
		writeFileSync(authFile(h), JSON.stringify({ expires_at: 1 }));
		check("loadTokens with no access_token is null", loadTokens(h) === null);
		writeFileSync(authFile(h), JSON.stringify({ access_token: "" }));
		check("loadTokens with an empty access_token is null", loadTokens(h) === null);
	}

	// ── clearTokens ──────────────────────────────────────────────────────────
	{
		const h = home();
		saveTokens({ access_token: "x", expires_at: 0 }, h);
		clearTokens(h);
		check("clearTokens removes the file", !existsSync(authFile(h)) && loadTokens(h) === null);
		clearTokens(h); // again on a now-missing file
		check("clearTokens on a missing file does not throw", true);
	}

	// ── isExpired: 60s skew, expires_at 0 = non-expiring ─────────────────────
	{
		const t = (expires_at: number): StoredTokens => ({ access_token: "a", expires_at });
		check("expires_at 0 is never expired", isExpired(t(0), 999_999_999) === false);
		check("now well before the skew window is not expired", isExpired(t(100_000), 30_000) === false);
		check("now exactly at expires_at - skew is expired", isExpired(t(100_000), 40_000) === true);
		check("now one ms before the skew threshold is not expired", isExpired(t(100_000), 39_999) === false);
	}
		check("no stored tokens -> null", (await getValidAccessToken({ home: home(), now: 1000 })) === null);
	{
		const h = home();
		saveTokens({ access_token: "fresh", refresh_token: "rt", expires_at: 100_000 }, h);
		let refreshCalled = false;
		const tok = await getValidAccessToken({ home: h, now: 1000, refresh: async () => { refreshCalled = true; throw new Error("should not run"); } });
		check("a fresh token is returned without refreshing", tok === "fresh" && refreshCalled === false);
	}
	{
		const h = home();
		saveTokens({ access_token: "stale", expires_at: 1000 }, h); // expired, no refresh_token
		check("expired with no refresh_token returns the stale token", (await getValidAccessToken({ home: h, now: 999_999 })) === "stale");
	}
	{
		const h = home();
		saveTokens({ access_token: "stale", refresh_token: "RT", expires_at: 1000, gateway_base_url: "https://nakata.app/cli-v1" }, h);
		const tok = await getValidAccessToken({ home: h, now: 5000, refresh: async () => ({ access_token: "NEW", expires_in: 3600 }) as never });
		const saved = loadTokens(h);
		check("expired token is refreshed and the new token returned", tok === "NEW");
		check("the refreshed token is persisted", saved?.access_token === "NEW" && saved?.expires_at === 5000 + 3600 * 1000);
		check("old refresh_token is kept when the response omits one", saved?.refresh_token === "RT");
		check("refresh preserves the inference gateway binding", saved?.gateway_base_url === "https://nakata.app/cli-v1");
	}
	{
		const h = home();
		saveTokens({ access_token: "stale", refresh_token: "OLD", expires_at: 1000 }, h);
		await getValidAccessToken({ home: h, now: 5000, refresh: async () => ({ access_token: "NEW", refresh_token: "ROTATED", expires_in: 10 }) as never });
		check("a rotated refresh_token from the response is persisted", loadTokens(h)?.refresh_token === "ROTATED");
	}
	{
		const h = home();
		saveTokens({ access_token: "stale", refresh_token: "RT", expires_at: 1000 }, h);
		const tok = await getValidAccessToken({ home: h, now: 999_999, refresh: async () => { throw new Error("boom"); } });
		check("refresh failure returns the stale token (not null)", tok === "stale");
	}

	console.error(`\nsmoke-auth-store: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

await main();
