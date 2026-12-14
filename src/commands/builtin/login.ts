import type { LocalCommand } from "../types.ts";
import { isOAuthConfigured, loadOAuthConfig } from "../../auth/oauth.ts";
import { loginWithLoopback } from "../../auth/login.ts";
import { isExpired, loadTokens } from "../../auth/store.ts";

export const loginCommand: LocalCommand = {
	type: "local",
	name: "login",
	description: "Authenticate with a configured inference gateway (OAuth 2.0 + PKCE).",
	async execute(input) {
		if (input.args[0]?.toLowerCase() === "status") {
			const tokens = loadTokens();
			if (!tokens) {
				return {
					content: JSON.stringify({
						signedIn: false,
						expired: false,
						expiresAt: null,
					}),
				};
			}
			return {
				content: JSON.stringify({
					signedIn: true,
					expired: isExpired(tokens, Date.now()),
					expiresAt: tokens.expires_at,
				}),
			};
		}

		if (!isOAuthConfigured()) {
			return {
				content:
					"OAuth is not configured. Set SVELKA_OAUTH_AUTHORIZE_URL, " +
					"SVELKA_OAUTH_TOKEN_URL, SVELKA_OAUTH_CLIENT_ID, and SVELKA_GATEWAY_BASE_URL " +
					"for your self-hosted inference gateway, or configure an API key with /key.",
				isError: true,
			};
		}
		try {
			await loginWithLoopback(loadOAuthConfig(), {
				onAuthorizeUrl: (url) =>
					process.stderr.write(`Open this URL to log in:\n${url}\n`),
			});
			return { content: "✓ Signed in." };
		} catch (e) {
			return {
				content: `Login failed: ${e instanceof Error ? e.message : String(e)}`,
				isError: true,
			};
		}
	},
};
