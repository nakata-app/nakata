// Production-path integration for the account service (CONTRACT 33/34/23/42):
// the REAL auth token store + the REAL resolver + a test gateway. Proves fresh
// install, restart/restore, and account switch with no entitlement leak — the
// same code the CLI login/whoami/logout surfaces call.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveTokens } from "../auth/store.ts";
import {
	clearAccountCaches,
	getAccountState,
	hasDeviceSession,
} from "./service.ts";
import { FREE_ENT, FREE_SUB, PRO_ENT, PRO_SUB, TestGateway } from "./test-gateway.ts";

const homes: string[] = [];
function home(): string {
	const h = mkdtempSync(join(tmpdir(), "svelka-svc-"));
	homes.push(h);
	return h;
}
afterEach(() => {
	while (homes.length) rmSync(homes.pop() as string, { recursive: true, force: true });
});

/** Persist a device session for `bearer` at `home`, the way login's token
 * exchange does (gateway_base_url stamped so the account gateway is used). */
function persistSession(h: string, gw: TestGateway, bearer: string): void {
	saveTokens(
		{ access_token: bearer, expires_at: 0, gateway_base_url: gw.baseUrl },
		h,
	);
}

describe("[34] fresh install → no account until login", () => {
	test("a clean client has no device session and resolves to unauthenticated", async () => {
		const h = home();
		expect(hasDeviceSession(h)).toBe(false);
		const outcome = await getAccountState({ home: h });
		expect("state" in outcome && outcome.state.authenticated).toBe(false);
	});

	test("after login (session persisted), the gateway resolves the account Pro", async () => {
		const gw = new TestGateway();
		gw.setAccount({ accountId: "u", email: "u@x.com", subscription: PRO_SUB, entitlements: PRO_ENT });
		const h = home();
		const bearer = gw.login("u");
		persistSession(h, gw, bearer);

		const outcome = await getAccountState({ home: h, fetchImpl: gw.fetchImpl });
		expect("state" in outcome).toBe(true);
		if ("state" in outcome && outcome.state.authenticated) {
			// The REAL gateway /models response carries plan + entitled models, not
			// an email, so we assert the plan (the subscription truth).
			expect(outcome.state.subscription.plan).toBe("pro");
			expect(outcome.state.subscription.status).toBe("active");
		}
	});
});

describe("[33] restart/restore — session persists across a 'restart'", () => {
	test("a second resolve from the same HOME (simulated relaunch) restores Pro", async () => {
		const gw = new TestGateway();
		gw.setAccount({ accountId: "u", subscription: PRO_SUB, entitlements: PRO_ENT });
		const h = home();
		persistSession(h, gw, gw.login("u"));

		// First launch resolves + caches.
		const first = await getAccountState({ home: h, fetchImpl: gw.fetchImpl });
		expect("state" in first && first.state.authenticated).toBe(true);

		// "Restart": a brand-new getAccountState call from the SAME persisted HOME.
		const relaunch = await getAccountState({ home: h, fetchImpl: gw.fetchImpl });
		expect("state" in relaunch).toBe(true);
		if ("state" in relaunch && relaunch.state.authenticated) {
			expect(relaunch.state.subscription.plan).toBe("pro");
		}
	});
});

describe("[23] account switch — no entitlement leak from user A to user B", () => {
	test("logout clears the cache; a new login as a FREE user sees no Pro", async () => {
		const gw = new TestGateway();
		gw.setAccount({ accountId: "pro-user", subscription: PRO_SUB, entitlements: PRO_ENT });
		gw.setAccount({ accountId: "free-user", subscription: FREE_SUB, entitlements: FREE_ENT });
		const h = home(); // same machine

		// Sign in as the Pro user, resolve (caches Pro).
		persistSession(h, gw, gw.login("pro-user"));
		const a = await getAccountState({ home: h, fetchImpl: gw.fetchImpl });
		expect("state" in a && a.state.authenticated && a.state.subscription.plan).toBe("pro");

		// Logout: clear session + entitlement cache (what /logout does).
		clearAccountCaches(h);

		// Sign in as the FREE user on the same machine.
		persistSession(h, gw, gw.login("free-user"));
		const b = await getAccountState({ home: h, fetchImpl: gw.fetchImpl });
		expect("state" in b).toBe(true);
		if ("state" in b && b.state.authenticated) {
			// No Pro leaked from user A: user B resolves as free (the gateway returns
			// plan=free for the free session; identity is derived plan-scoped).
			expect(b.state.subscription.plan).toBe("free");
			expect(b.state.entitlements.features).toEqual([]);
			expect(b.state.entitlements.providerAccess).toEqual([]);
		}
	});
});

describe("profile/home consistency: no default falls back to the real machine home", () => {
	// service.ts previously defaulted `home` to bare node:os homedir(). Under an
	// active --profile (SVELKA_RUNTIME_HOME set to the profile's own runtime
	// home, as activateProfileFromArgv does), that meant getAccountState() /
	// hasDeviceSession() / clearAccountCaches() silently resolved the REAL
	// machine's ~/.svelka session instead of the profile's own
	// (auth/store.ts already used the profile-aware runtimeHome()). A profile
	// session could therefore authenticate as the host machine's account.
	let prevRuntimeHome: string | undefined;
	let prevNakataRuntimeHome: string | undefined;
	let profileHome: string;
	beforeEach(() => {
		prevRuntimeHome = process.env.SVELKA_RUNTIME_HOME;
		prevNakataRuntimeHome = process.env.NAKATA_RUNTIME_HOME;
		profileHome = home();
		// nakataEnv reads NAKATA_* first, so a legacy-only override would still
		// resolve the operator's real ~/.nakata runtime home.
		delete process.env.NAKATA_RUNTIME_HOME;
		process.env.SVELKA_RUNTIME_HOME = profileHome;
	});
	afterEach(() => {
		if (prevRuntimeHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
		else process.env.SVELKA_RUNTIME_HOME = prevRuntimeHome;
		if (prevNakataRuntimeHome === undefined) delete process.env.NAKATA_RUNTIME_HOME;
		else process.env.NAKATA_RUNTIME_HOME = prevNakataRuntimeHome;
	});

	test("hasDeviceSession() with no explicit home reads the profile's runtime home", () => {
		expect(hasDeviceSession()).toBe(false);
		saveTokens({ access_token: "profile-tok", expires_at: 0 }, profileHome);
		expect(hasDeviceSession()).toBe(true);
	});

	test("getAccountState() with no explicit home resolves the profile's own bearer", async () => {
		const gw = new TestGateway();
		gw.setAccount({ accountId: "profile-user", subscription: PRO_SUB, entitlements: PRO_ENT });
		const bearer = gw.login("profile-user");
		saveTokens({ access_token: bearer, expires_at: 0, gateway_base_url: gw.baseUrl }, profileHome);

		let capturedAuth = "";
		const wrappedFetch: typeof gw.fetchImpl = (async (url, init) => {
			const headers = (init as { headers?: Record<string, string> } | undefined)?.headers;
			capturedAuth = headers?.Authorization ?? headers?.authorization ?? "";
			return gw.fetchImpl(url, init);
		}) as typeof gw.fetchImpl;

		const outcome = await getAccountState({ fetchImpl: wrappedFetch });
		expect("state" in outcome && outcome.state.authenticated).toBe(true);
		expect(capturedAuth).toBe(`Bearer ${bearer}`);
	});

	test("clearAccountCaches() with no explicit home clears the profile's own cache", async () => {
		const gw = new TestGateway();
		gw.setAccount({ accountId: "profile-user", subscription: PRO_SUB, entitlements: PRO_ENT });
		persistSession(profileHome, gw, gw.login("profile-user"));
		const before = await getAccountState({ home: profileHome, fetchImpl: gw.fetchImpl });
		expect("state" in before && before.state.authenticated && before.state.subscription.plan).toBe("pro");

		clearAccountCaches();

		// A subsequent resolve against a gateway that would now deny it (plan
		// downgraded to free) must NOT reuse a stale cached Pro snapshot from the
		// profile home; the fresh gateway answer must win.
		gw.setAccount({ accountId: "profile-user", subscription: FREE_SUB, entitlements: FREE_ENT });
		const after = await getAccountState({ home: profileHome, fetchImpl: gw.fetchImpl });
		expect("state" in after && after.state.authenticated && after.state.subscription.plan).toBe("free");
	});
});
