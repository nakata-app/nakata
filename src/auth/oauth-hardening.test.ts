import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loginWithLoopback } from "./login.ts";
import { exchangeCode, type OAuthConfig } from "./oauth.ts";
import { loadTokens } from "./store.ts";

const config: OAuthConfig = {
	authorizeUrl: "https://example.test/authorize",
	tokenUrl: "https://example.test/token",
	clientId: "svelka-test",
	redirectUri: "http://127.0.0.1:8765/callback",
	scopes: ["inference"],
};

async function withFetch(
	impl: (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>,
	run: () => Promise<void>,
): Promise<void> {
	const previous = globalThis.fetch;
	globalThis.fetch = Object.assign(impl, { preconnect: previous.preconnect });
	try {
		await run();
	} finally {
		(globalThis as { fetch: typeof fetch }).fetch = previous;
	}
}

test("OAuth rejects a token response with a non-string access_token", async () => {
	await withFetch(
		(async () =>
			new Response(JSON.stringify({ access_token: 123 }), {
				status: 200,
				headers: { "content-type": "application/json" },
			})),
		async () => {
			await expect(exchangeCode(config, "code", "verifier")).rejects.toThrow(
				"invalid access_token",
			);
		},
	);
});

test("OAuth rejects invalid expires_in instead of persisting poisoned expiry state", async () => {
	await withFetch(
		(async () =>
			new Response(
				JSON.stringify({ access_token: "token", expires_in: -1 }),
				{ status: 200 },
			)),
		async () => {
			await expect(exchangeCode(config, "code", "verifier")).rejects.toThrow(
				"invalid expires_in",
			);
		},
	);
});

test("pre-aborted OAuth login exits before binding a callback server", async () => {
	const controller = new AbortController();
	controller.abort();
	await expect(
		loginWithLoopback(config, { signal: controller.signal }),
	).rejects.toThrow("aborted");
});

test("malformed stored OAuth state is never returned as a usable token", () => {
	const home = mkdtempSync(join(tmpdir(), "svelka-auth-invalid-"));
	const stateDir = join(home, ".svelka");
	const path = join(stateDir, "auth.json");
	try {
		mkdirSync(stateDir, { recursive: true });
		writeFileSync(path, JSON.stringify({ access_token: "token", expires_at: -1 }));
		expect(loadTokens(home)).toBeNull();
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});
