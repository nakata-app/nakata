// Security review (CONTRACT 6/37/44): credential files are 0600, tokens never
// appear in traces/messages, and the observability path is secret-free.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveEntitlementCache } from "./entitlement-cache.ts";
import { accountTrace, tokenFingerprint } from "./observability.ts";
import { describeGatewayFailure } from "./service.ts";
import { PRO_ENT, PRO_SUB } from "./test-gateway.ts";
import type { AccountSnapshot } from "./types.ts";

const homes: string[] = [];
function home(): string {
	const h = mkdtempSync(join(tmpdir(), "svelka-sec-"));
	homes.push(h);
	return h;
}
afterEach(() => {
	while (homes.length) rmSync(homes.pop() as string, { recursive: true, force: true });
});

const snap: AccountSnapshot = {
	identity: { accountId: "acct-123", email: "u@x.com" },
	subscription: PRO_SUB,
	entitlements: PRO_ENT,
	source: "gateway",
	fetchedAt: Date.now(),
};

describe("[6] credential/cache files are owner-only (0600)", () => {
	test("the entitlement cache is written with 0600 permissions", () => {
		const h = home();
		saveEntitlementCache(snap, h);
		const mode = statSync(join(h, ".svelka", "account-entitlements.json")).mode & 0o777;
		expect(mode).toBe(0o600);
	});
});

describe("[37/44] no secret leakage in traces or messages", () => {
	test("tokenFingerprint never returns the token itself", () => {
		const bearer = "pst_super_secret_abcdefghijklmnop";
		const fp = tokenFingerprint(bearer);
		expect(fp).not.toContain("super_secret");
		expect(fp).not.toContain(bearer);
		expect(fp).not.toContain("mnop"); // fingerprints never disclose a credential suffix
			expect(fp).toMatch(/^sha256:[0-9a-f]{12}\(33\)$/);
	});

	test("accountTrace contains only safe identifiers, no token field", () => {
		const trace = accountTrace(snap, { providerDecision: "anthropic:allowed" });
		const serialized = JSON.stringify(trace);
		expect(serialized).toContain("acct-123");
		expect(serialized).toContain("pro");
		// No credential-shaped material.
		expect(serialized).not.toContain("pst_");
		expect(serialized).not.toContain("Bearer");
	});

	test("failure messages never include tokens or internal payloads", () => {
		for (const kind of [
			"unauthenticated",
			"forbidden",
			"quota_exhausted",
			"subscription_inactive",
			"revoked",
			"gateway_unavailable",
		] as const) {
			const msg = describeGatewayFailure({ kind } as never);
			expect(msg).not.toContain("pst_");
			expect(msg).not.toContain("Bearer");
			expect(msg.length).toBeGreaterThan(0);
		}
	});
});
