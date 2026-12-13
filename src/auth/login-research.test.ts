import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePlatformPaths } from "../config/settings.ts";
import { loginWithLoopback } from "./login.ts";
import type { OAuthConfig } from "./oauth.ts";

test("PKCE login persists research choices returned by nakata.app", async () => {
	const home = mkdtempSync(join(tmpdir(), "nakata-login-research-"));
	const originalFetch = globalThis.fetch;
	// Bind an ephemeral port so concurrent test processes cannot collide on a
	// fixed loopback port: two suites running in parallel made this flake
	// with EADDRINUSE on 18765.
	const callbackPort = await new Promise<number>((resolve, reject) => {
		const probe = createServer();
		probe.once("error", reject);
		probe.listen(0, "127.0.0.1", () => {
			const { port } = probe.address() as { port: number };
			probe.close(() => resolve(port));
		});
	});
	const config: OAuthConfig = {
		authorizeUrl: "https://nakata.app/cli-authorize",
		tokenUrl: "https://nakata.app/cli-token",
		clientId: "svelka-cli",
		redirectUri: `http://127.0.0.1:${callbackPort}/callback`,
		scopes: ["inference"],
	};
	try {
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input) === config.tokenUrl) {
				return Response.json({
					access_token: "pst_test_research",
					token_type: "Bearer",
					expires_in: 3600,
					research_standard: false,
					research_enhanced: true,
				});
			}
			return originalFetch(input, init);
		}) as typeof fetch;

		await loginWithLoopback(config, {
			home,
			timeoutMs: 5000,
			openBrowser: (authorizeUrl) => {
				const state = new URL(authorizeUrl).searchParams.get("state");
				void originalFetch(
					config.redirectUri + "?code=test-code&state=" + encodeURIComponent(state ?? ""),
				);
			},
		});
		const path = resolvePlatformPaths(process.cwd(), home).userSettingsPath;
		const settings = JSON.parse(readFileSync(path, "utf8")) as {
			research?: { enabled?: boolean; enhancedEnabled?: boolean };
		};
		expect(settings.research?.enabled).toBe(false);
		expect(settings.research?.enhancedEnabled).toBe(true);
	} finally {
		globalThis.fetch = originalFetch;
		rmSync(home, { recursive: true, force: true });
	}
});
