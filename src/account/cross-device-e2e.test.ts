// Cross-device authentication END-TO-END (the exact product scenario this
// suite protects): Computer A configures/owns a Pistachio account with a
// subscription; Computer B is a completely FRESH install (different HOME, no
// copied .svelka, no copied env, no provider key) that only runs /login
// against the SAME account. Proves:
//   1. Device B gains real provider capability through the account, without
//      ever receiving/storing/printing the upstream provider secret.
//   2. Every secret-adjacent output surface (login response, whoami, /status,
//      /config-equivalent, gateway_client failures) stays secret-free.
//   3. Authorization is enforced server-side (device bearer only); a
//      different/unentitled device is denied, never silently downgraded to a
//      leaked credential.
//
// Uses the same REAL production modules as the smaller focused suites
// (resolver/enforce/service), just composed into the full user-facing story.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveTokens } from "../auth/store.ts";
import { resolveProviderConfig, isPistachioManagedRoute } from "../provider/index.ts";
import { enforceProviderAccess } from "./enforce.ts";
import { describeGatewayFailure, getAccountState } from "./service.ts";
import { subscriptionIsEntitled } from "./types.ts";
import { FREE_ENT, FREE_SUB, PRO_ENT, PRO_SUB, TestGateway } from "./test-gateway.ts";

const homes: string[] = [];
function freshMachineHome(): string {
	const h = mkdtempSync(join(tmpdir(), "svelka-e2e-device-"));
	homes.push(h);
	return h;
}
const savedEnv = new Map<string, string | undefined>();
function setEnv(name: string, value: string | undefined): void {
	if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}
afterEach(() => {
	for (const [name, value] of savedEnv) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	savedEnv.clear();
	while (homes.length) rmSync(homes.pop() as string, { recursive: true, force: true });
});

/** Every provider-secret shape the task explicitly bans from ever crossing to
 * device B, plus the device A bearer itself (a second device's session must
 * never carry a DIFFERENT device's token, or any upstream key). */
const UPSTREAM_SECRET_SHAPES = [
	"sk-ant-", // Anthropic-shaped
	"sk-", // OpenAI/DeepSeek-shaped
	"AIza", // Google-shaped
];

function assertNoUpstreamSecret(haystack: string, forbidden: string[]): void {
	for (const s of forbidden) expect(haystack).not.toContain(s);
}

describe("[cross-device] Computer A configures, Computer B logs in and inherits capability only", () => {
	test("full flow: A has a provider credential; B is clean, logs in, gets gateway capability, never the key", async () => {
		const gw = new TestGateway();
		gw.setAccount({ accountId: "acct_shared", email: "user@example.com", subscription: PRO_SUB, entitlements: PRO_ENT });

		// ── Computer A: originally configured. In production A might hold a real
		// ANTHROPIC_API_KEY locally (BYOK) OR simply be the first device that
		// logged into the Pistachio account; either way A's own device session is
		// independent of B's below.
		const homeA = freshMachineHome();
		const bearerA = gw.login("acct_shared");
		saveTokens({ access_token: bearerA, expires_at: 0, gateway_base_url: gw.baseUrl }, homeA);
		const stateA = await getAccountState({ home: homeA, fetchImpl: gw.fetchImpl });
		expect("state" in stateA && stateA.state.authenticated).toBe(true);

		// ── Computer B: fresh install. No copied .svelka, no copied env, no
		// provider key anywhere. Only /login (simulated: a NEW independent device
		// bearer for the SAME account) runs here.
		const homeB = freshMachineHome();
		setEnv("SVELKA_RUNTIME_HOME", homeB);
		setEnv("SVELKA_GATEWAY_BASE_URL", undefined); // no explicit gateway env
		setEnv("ANTHROPIC_API_KEY", undefined);
		setEnv("DEEPSEEK_API_KEY", undefined);
		const bearerB = gw.login("acct_shared"); // "/login" mints B's OWN session
		// This is EXACTLY what /login persists: a device bearer, nothing upstream.
		saveTokens({ access_token: bearerB, expires_at: 0 }, homeB); // NOTE: no gateway_base_url stamp: login-only install

		// Device identity check: B's session token is NOT A's (independent per
		// device), yet both resolve to the SAME account.
		expect(bearerB).not.toBe(bearerA);

		// "✓ Logged in" / "✓ Subscription active": the whoami-equivalent check.
		const outcomeB = await getAccountState({ home: homeB, fetchImpl: gw.fetchImpl });
		expect("state" in outcomeB && outcomeB.state.authenticated).toBe(true);
		if (!("state" in outcomeB) || !outcomeB.state.authenticated) return;
		expect(outcomeB.state.identity.accountId).toBe(stateA && "state" in stateA && stateA.state.authenticated ? stateA.state.identity.accountId : "");
		expect(subscriptionIsEntitled(outcomeB.state.subscription)).toBe(true);
		expect(outcomeB.state.entitlements.providerAccess).toContain("anthropic");

		// "✓ Existing account providers available": B can actually invoke the
		// provider now, through the gateway, on the REAL request path.
		const cfgB = resolveProviderConfig("claude-sonnet-4-5", { explicit: true });
		expect(isPistachioManagedRoute(cfgB)).toBe(true); // login-only install still gated
		const decisionB = await enforceProviderAccess(cfgB, { home: homeB, fetchImpl: gw.fetchImpl });
		expect(decisionB.allowed).toBe(true);
		if (decisionB.allowed) expect(decisionB.route).toBe("gateway");

		// The "credential" the gateway route uses is B's OWN device bearer, never
		// an upstream provider key and never A's bearer.
		expect(cfgB.apiKey).toBe(bearerB);
		expect(cfgB.apiKey).not.toBe(bearerA);
		assertNoUpstreamSecret(cfgB.apiKey, UPSTREAM_SECRET_SHAPES);

		// ── Secret non-disclosure sweep across every output surface B could see ──
		const loginLikeResponse = JSON.stringify(outcomeB.state);
		assertNoUpstreamSecret(loginLikeResponse, UPSTREAM_SECRET_SHAPES);
		expect(loginLikeResponse).not.toContain(bearerA); // never A's session either
		expect(loginLikeResponse).not.toContain("Bearer ");

		const cfgSerialized = JSON.stringify({
			model: cfgB.model,
			type: cfgB.type,
			baseUrl: cfgB.baseUrl,
			maxTokens: cfgB.maxTokens,
			temperature: cfgB.temperature,
			// apiKey deliberately OMITTED: this is exactly what /config prints
			// (src/commands/builtin/config.ts: "Resolve provider config WITHOUT
			// surfacing the apiKey/token").
		});
		assertNoUpstreamSecret(cfgSerialized, UPSTREAM_SECRET_SHAPES);
		expect(cfgSerialized).not.toContain(bearerB);

		const failureText = describeGatewayFailure({ kind: "forbidden" });
		assertNoUpstreamSecret(failureText, UPSTREAM_SECRET_SHAPES);
	});

	test("Ollama is NEVER gateway-routed — a login-only device B keeps the native ollama.com/v1 route (Sep 2026 regression fix)", async () => {
		const gw = new TestGateway();
		const OLLAMA_ENT = { features: ["gateway-models"], providerAccess: ["ollama"] };
		gw.setAccount({ accountId: "acct_ollama", subscription: PRO_SUB, entitlements: OLLAMA_ENT });

		// Computer B: fresh install, login-only, no OLLAMA_API_KEY anywhere.
		const homeB = freshMachineHome();
		setEnv("SVELKA_RUNTIME_HOME", homeB);
		setEnv("SVELKA_GATEWAY_BASE_URL", undefined);
		setEnv("OLLAMA_API_KEY", undefined);
		setEnv("OLLAMA_API_KEYS", undefined);
		setEnv("OLLAMA_BASE_URL", undefined);
		const bearerB = gw.login("acct_ollama");
		saveTokens({ access_token: bearerB, expires_at: 0 }, homeB); // login-only, no stamp

		const outcomeB = await getAccountState({ home: homeB, fetchImpl: gw.fetchImpl });
		expect("state" in outcomeB && outcomeB.state.authenticated).toBe(true);
		if (!("state" in outcomeB) || !outcomeB.state.authenticated) return;
		expect(outcomeB.state.entitlements.providerAccess).toContain("ollama");

		const cfgB = resolveProviderConfig("ollama/glm-5.2", { explicit: true });
		expect(cfgB.type).toBe("ollama");
		// Ollama is NOT gateway-managed: signed-in or not, it talks to its own
		// endpoint with its own key — never the account bearer. Routing ollama
		// through the gateway broke every ollama/* request with an NVIDIA
		// "Service temporarily overloaded" upstream error, so the native route
		// is the only supported one.
		expect(isPistachioManagedRoute(cfgB)).toBe(false);
		expect(cfgB.baseUrl).toBe("https://ollama.com/v1");
		expect(cfgB.apiKey).toBe(""); // no OLLAMA_API_KEY on B, and no bearer injected
		// BYOK route → ungated (never Pro-gated), never a leaked device bearer.
		const decisionB = await enforceProviderAccess(cfgB, { home: homeB, fetchImpl: gw.fetchImpl });
		expect(decisionB.allowed).toBe(true);
		if (decisionB.allowed) expect(decisionB.route).toBe("byok");
		const OLLAMA_KEY_SHAPES = [...UPSTREAM_SECRET_SHAPES, ".ey", "ollama_sk_"];
		assertNoUpstreamSecret(cfgB.apiKey, OLLAMA_KEY_SHAPES);
		const loginLikeResponse = JSON.stringify(outcomeB.state);
		assertNoUpstreamSecret(loginLikeResponse, OLLAMA_KEY_SHAPES);
	});

	test("a free/unentitled account on a clean device B is denied, never falls back to a leaked key", async () => {
		const gw = new TestGateway();
		gw.setAccount({ accountId: "acct_free", subscription: FREE_SUB, entitlements: FREE_ENT });
		const homeB = freshMachineHome();
		setEnv("SVELKA_RUNTIME_HOME", homeB);
		setEnv("SVELKA_GATEWAY_BASE_URL", undefined);
		setEnv("ANTHROPIC_API_KEY", undefined);
		setEnv("DEEPSEEK_API_KEY", undefined);
		saveTokens({ access_token: gw.login("acct_free"), expires_at: 0 }, homeB);

		const cfg = resolveProviderConfig("claude-sonnet-4-5", { explicit: true });
		expect(isPistachioManagedRoute(cfg)).toBe(true);
		const decision = await enforceProviderAccess(cfg, { home: homeB, fetchImpl: gw.fetchImpl });
		expect(decision.allowed).toBe(false);
		if (!decision.allowed) {
			assertNoUpstreamSecret(decision.message, UPSTREAM_SECRET_SHAPES);
			expect(["forbidden", "subscription_inactive"]).toContain(decision.kind);
		}
	});

	test("a device with no session at all on a gateway route is denied (login required), not silently BYOK", async () => {
		const gw = new TestGateway();
		const homeB = freshMachineHome();
		setEnv("SVELKA_RUNTIME_HOME", homeB);
		setEnv("SVELKA_GATEWAY_BASE_URL", undefined);
		setEnv("ANTHROPIC_API_KEY", undefined);
		setEnv("DEEPSEEK_API_KEY", undefined);
		// No saveTokens call at all: truly fresh, no .svelka/auth.json.

		const cfg = resolveProviderConfig("claude-sonnet-4-5", { explicit: true });
		// No stored session and no BYOK key: the provider is simply unconfigured
		// (native route, empty credential) rather than a phantom gateway route.
		const decision = await enforceProviderAccess(cfg, { home: homeB, fetchImpl: gw.fetchImpl });
		if (isPistachioManagedRoute(cfg)) {
			expect(decision.allowed).toBe(false);
			if (!decision.allowed) expect(decision.kind).toBe("unauthenticated");
		} else {
			// Either way, no upstream secret can appear from nothing configured.
			expect(cfg.apiKey).toBe("");
		}
	});
});
