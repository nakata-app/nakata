// Provider-credential provisioning: the client sends a BYOK secret to the
// account gateway EXACTLY ONCE, authenticated by the caller's own bearer, and
// only claims success on an explicit server acknowledgement.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveTokens } from "../auth/store.ts";
import { provisionProviderCredential } from "./credential-provisioning.ts";
import type { ProvisionFetchImpl } from "./credential-provisioning.ts";

const homes: string[] = [];
function home(): string {
	const h = mkdtempSync(join(tmpdir(), "svelka-provision-"));
	homes.push(h);
	return h;
}
afterEach(() => {
	while (homes.length) rmSync(homes.pop() as string, { recursive: true, force: true });
});

describe("[provision] a BYOK key is sent to the account gateway exactly once, bearer-authenticated", () => {
	test("success: the request carries the bearer + provider + key, and only an explicit ok:true is treated as provisioned", async () => {
		const h = home();
		saveTokens({ access_token: "pst_device_bearer", expires_at: 0 }, h);
		let seenUrl = "";
		let seenAuth = "";
		let seenBody: Record<string, unknown> = {};
		const fetchImpl: ProvisionFetchImpl = async (url, init) => {
			seenUrl = url;
			seenAuth = init.headers.Authorization;
			seenBody = JSON.parse(init.body);
			return { status: 200, ok: true, json: async () => ({ ok: true }) };
		};
		const result = await provisionProviderCredential("ollama", "ol-secret-key", {
			home: h,
			fetchImpl,
		});
		expect(result.ok).toBe(true);
		expect(seenUrl).toContain("provider-credentials");
		expect(seenAuth).toBe("Bearer pst_device_bearer");
		expect(seenBody).toMatchObject({ provider: "ollama", api_key: "ol-secret-key" });
	});

	test("not signed in: no network call is made, and the caller is told to /login", async () => {
		const h = home(); // no saveTokens: no session
		let called = false;
		const fetchImpl: ProvisionFetchImpl = async () => {
			called = true;
			return { status: 200, ok: true, json: async () => ({ ok: true }) };
		};
		const result = await provisionProviderCredential("ollama", "ol-secret-key", {
			home: h,
			fetchImpl,
		});
		expect(result.ok).toBe(false);
		expect(called).toBe(false);
		if (!result.ok) expect(result.error).toContain("/login");
	});

	test("HTTP failure (e.g. 403 forbidden) is a typed error, never claimed as success", async () => {
		const h = home();
		saveTokens({ access_token: "pst_device_bearer", expires_at: 0 }, h);
		const fetchImpl: ProvisionFetchImpl = async () => ({
			status: 403,
			ok: false,
			json: async () => ({ error: { message: "plan does not allow BYOK provisioning" } }),
		});
		const result = await provisionProviderCredential("ollama", "ol-secret-key", {
			home: h,
			fetchImpl,
		});
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error).toContain("plan does not allow");
	});

	test("a 200 response WITHOUT an explicit ok:true is NOT treated as provisioned", async () => {
		// Guards against a misconfigured proxy/gateway returning 200 with an
		// unrelated or empty body: provisioning must never be claimed on HTTP
		// status alone.
		const h = home();
		saveTokens({ access_token: "pst_device_bearer", expires_at: 0 }, h);
		const fetchImpl: ProvisionFetchImpl = async () => ({
			status: 200,
			ok: true,
			json: async () => ({}),
		});
		const result = await provisionProviderCredential("ollama", "ol-secret-key", {
			home: h,
			fetchImpl,
		});
		expect(result.ok).toBe(false);
	});

	test("a network error is a typed error, never a thrown exception", async () => {
		const h = home();
		saveTokens({ access_token: "pst_device_bearer", expires_at: 0 }, h);
		const fetchImpl: ProvisionFetchImpl = async () => {
			throw new Error("ECONNREFUSED");
		};
		const result = await provisionProviderCredential("ollama", "ol-secret-key", {
			home: h,
			fetchImpl,
		});
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error).toContain("ECONNREFUSED");
	});

	test("an unreadable (non-JSON) response body is a typed error, not a thrown exception", async () => {
		const h = home();
		saveTokens({ access_token: "pst_device_bearer", expires_at: 0 }, h);
		const fetchImpl: ProvisionFetchImpl = async () => ({
			status: 200,
			ok: true,
			json: async () => {
				throw new Error("invalid json");
			},
		});
		const result = await provisionProviderCredential("ollama", "ol-secret-key", {
			home: h,
			fetchImpl,
		});
		expect(result.ok).toBe(false);
	});
});
