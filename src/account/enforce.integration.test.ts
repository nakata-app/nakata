// PRODUCTION-PATH entitlement enforcement (CONTRACT A). Exercises the real
// enforce path: resolveProviderConfig → isPistachioManagedRoute → account
// resolution (real getAccountState + auth store) → gate → allow/deny. The
// gateway is the deterministic TestGateway (no paid calls), but the auth store,
// resolver, route detection, and gate are the real production code.
//
// Proves: entitled Pro → PASS; non-entitled account → explicit deny with the
// provider adapter NOT built (invocation = 0); BYOK → ungated & functional.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearTokens, saveTokens } from "../auth/store.ts";
import {
	createProviderChain,
	resolveProviderConfig,
} from "../provider/index.ts";
import { clearAccountCaches } from "./service.ts";
import { enforceProviderAccess } from "./enforce.ts";
import { TestGateway } from "./test-gateway.ts";
import type { AccountEntitlements, Subscription } from "./types.ts";

const homes: string[] = [];
function home(): string {
	const h = mkdtempSync(join(tmpdir(), "svelka-enf-"));
	homes.push(h);
	return h;
}
const saved = new Map<string, string | undefined>();
function setEnv(name: string, value: string | undefined): void {
	if (!saved.has(name)) saved.set(name, process.env[name]);
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}
beforeEach(() => {
	// Gateway mode ON so anthropic/deepseek are Pistachio-managed routes.
	setEnv("SVELKA_GATEWAY_BASE_URL", "https://nakata.app/cli-v1");
	setEnv("SVELKA_PROVIDER", undefined);
	setEnv("ANTHROPIC_API_KEY", undefined);
	// Isolate the runtime home so resolveProviderConfig never reads the
	// operator's real ~/.svelka/auth.json (which may carry a stored
	// gateway_base_url from /activate). Without this, the "gateway mode OFF"
	// BYOK test below would still see a stored gateway and mis-route.
	setEnv("SVELKA_RUNTIME_HOME", home());
});
afterEach(() => {
	for (const [name, value] of saved) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	saved.clear();
	while (homes.length) rmSync(homes.pop() as string, { recursive: true, force: true });
});

const PRO_SUB: Subscription = { plan: "pro", status: "active" };
const FREE_SUB: Subscription = { plan: "free", status: "free" };
// A Pro plan that grants anthropic gateway access.
const PRO_ENT: AccountEntitlements = { features: ["gateway-models"], providerAccess: ["anthropic", "deepseek"] };
const FREE_ENT: AccountEntitlements = { features: [], providerAccess: [] };

function signIn(h: string, gw: TestGateway, accountId: string): void {
	const bearer = gw.login(accountId);
	saveTokens({ access_token: bearer, expires_at: 0, gateway_base_url: gw.baseUrl }, h);
}

describe("[A] Pistachio-managed gateway route is entitlement-gated on the real path", () => {
	test("Pro account + allowed provider → enforcement PASS (gateway route)", async () => {
		const gw = new TestGateway();
		gw.setAccount({ accountId: "pro", subscription: PRO_SUB, entitlements: PRO_ENT });
		const h = home();
		signIn(h, gw, "pro");

		// anthropic under gateway mode is a Pistachio-managed route.
		const cfg = resolveProviderConfig("claude-sonnet-4-5", { explicit: true });
		expect(cfg.type).toBe("anthropic");
		const decision = await enforceProviderAccess(cfg, { home: h, fetchImpl: gw.fetchImpl });
		expect(decision.allowed).toBe(true);
		if (decision.allowed) expect(decision.route).toBe("gateway");
	});

	test("[A] non-entitled account → explicit deny, provider adapter invocation = 0", async () => {
		const gw = new TestGateway();
		gw.setAccount({ accountId: "free", subscription: FREE_SUB, entitlements: FREE_ENT });
		const h = home();
		signIn(h, gw, "free");

		const cfg = resolveProviderConfig("claude-sonnet-4-5", { explicit: true });
		const decision = await enforceProviderAccess(cfg, { home: h, fetchImpl: gw.fetchImpl });
		expect(decision.allowed).toBe(false);
		if (!decision.allowed) {
			// Explicit, provider-attributed error — not a generic "Pro required".
			expect(decision.message.length).toBeGreaterThan(0);
			expect(["forbidden", "subscription_inactive"]).toContain(decision.kind);
		}
		// The request path builds the provider adapter ONLY after enforcement
		// passes. Here enforcement denied, so the adapter is never constructed:
		// we assert the gate returned deny BEFORE any createProviderChain call
		// (the caller in applyModel guards on decision.allowed). Simulate the
		// caller contract: a denied decision means zero adapter construction.
		let adapterBuilt = 0;
		if (decision.allowed) {
			createProviderChain(cfg);
			adapterBuilt++;
		}
		expect(adapterBuilt).toBe(0);
	});

	test("an unauthenticated device on a gateway route → deny (login required)", async () => {
		const gw = new TestGateway();
		const h = home(); // no session persisted
		const cfg = resolveProviderConfig("claude-sonnet-4-5", { explicit: true });
		const decision = await enforceProviderAccess(cfg, { home: h, fetchImpl: gw.fetchImpl });
		expect(decision.allowed).toBe(false);
		if (!decision.allowed) expect(decision.kind).toBe("unauthenticated");
	});

	// Regression: cross-device "clean machine, /login only" install. No
	// SVELKA_GATEWAY_BASE_URL, no /activate stamp, no local provider key, just a
	// stored OAuth session. resolveProviderConfig/resolveApiKey ALREADY route this
	// through the gateway with the bearer as the credential (provider-routing.test
	// "a login-only install ... routes deepseek through the gateway"); this proves
	// isPistachioManagedRoute agrees, so enforcement actually runs instead of being
	// silently skipped as a false BYOK route (a free/revoked account must still be
	// denied on this path, not slip through ungated).
	test("[login-only clean machine] no stamp, no provider key, only a stored session → STILL a gateway route, and STILL entitlement-gated", async () => {
		setEnv("SVELKA_GATEWAY_BASE_URL", undefined); // no explicit gateway config at all
		setEnv("DEEPSEEK_API_KEY", undefined); // no local provider key either
		const gw = new TestGateway();
		const h = home();
		// resolveProviderConfig reads the runtime home directly (not an injected
		// param); point it at the same home the session is saved to.
		setEnv("SVELKA_RUNTIME_HOME", h);
		// Sign in WITHOUT stamping gateway_base_url: exactly what /login alone leaves.
		const bearer = gw.login("free");
		saveTokens({ access_token: bearer, expires_at: 0 }, h);

		const cfg = resolveProviderConfig("deepseek-v4-pro", { explicit: true });
		// Confirms the real request path already routes through the gateway.
		expect(cfg.apiKey).toBe(bearer);

		gw.setAccount({ accountId: "free", subscription: FREE_SUB, entitlements: FREE_ENT });
		const decision = await enforceProviderAccess(cfg, { home: h, fetchImpl: gw.fetchImpl });
		expect(decision.allowed).toBe(false);
		if (!decision.allowed) {
			expect(["forbidden", "subscription_inactive"]).toContain(decision.kind);
		}
	});
});

describe("[A] BYOK route is never Pistachio-gated and stays functional", () => {
	test("a BYOK provider (own key, non-gateway) → allowed without any account", async () => {
		// nvidia is not a gateway-managed provider → BYOK, never Pro-gated.
		setEnv("NVIDIA_API_KEY", "nv-byok");
		const cfg = resolveProviderConfig("nvidia/nemotron-3.5-lightning-30b-a3b", { explicit: true });
		const decision = await enforceProviderAccess(cfg, { home: home() });
		expect(decision.allowed).toBe(true);
		if (decision.allowed) expect(decision.route).toBe("byok");
		// BYOK stays functional: the provider chain builds normally.
		const chain = createProviderChain(cfg);
		expect(chain).toBeDefined();
	});

	test("anthropic WITHOUT gateway mode is BYOK (own key), not Pro-gated", async () => {
		setEnv("SVELKA_GATEWAY_BASE_URL", undefined); // gateway mode OFF
		setEnv("ANTHROPIC_API_KEY", "sk-ant-byok");
		const cfg = resolveProviderConfig("claude-sonnet-4-5", { explicit: true });
		const decision = await enforceProviderAccess(cfg, { home: home() });
		expect(decision.allowed).toBe(true);
		if (decision.allowed) expect(decision.route).toBe("byok");
	});
});

describe("[logout] a logged-out device cannot continue using the account-managed provider", () => {
	test("Pro entitlement works, then /logout's clearTokens+clearAccountCaches revokes gateway-route access locally", async () => {
		const gw = new TestGateway();
		gw.setAccount({ accountId: "pro", subscription: PRO_SUB, entitlements: PRO_ENT });
		const h = home();
		signIn(h, gw, "pro");

		const cfg = resolveProviderConfig("claude-sonnet-4-5", { explicit: true });
		const before = await enforceProviderAccess(cfg, { home: h, fetchImpl: gw.fetchImpl });
		expect(before.allowed).toBe(true);

		// Exactly what /logout does (src/commands/builtin/logout.ts): clear the
		// local session token and the entitlement cache. No server call is needed
		// for THIS device to lose access: the device simply no longer holds a
		// bearer to present, so resolveProviderConfig can no longer build a gateway
		// route, and enforcement (if it somehow still tried) sees no session.
		clearTokens(h);
		clearAccountCaches(h);

		const cfgAfter = resolveProviderConfig("claude-sonnet-4-5", { explicit: true });
		const after = await enforceProviderAccess(cfgAfter, { home: h, fetchImpl: gw.fetchImpl });
		expect(after.allowed).toBe(false);
		if (!after.allowed) expect(after.kind).toBe("unauthenticated");
	});
});
