import type { LocalCommand } from "../types.ts";
import { isOAuthConfigured, loadOAuthConfig } from "../../auth/oauth.ts";
import { loginWithLoopback } from "../../auth/login.ts";
import { isExpired, loadTokens } from "../../auth/store.ts";
import {
	clearAccountCaches,
	describeGatewayFailure,
	getAccountState,
} from "../../account/service.ts";
import { subscriptionIsEntitled } from "../../account/types.ts";
import { loadSettings } from "../../config/settings.ts";
import { researchEnabled } from "../../research/experience.ts";
import { enhancedResearchEnabled } from "../../research/enhanced.ts";

export const loginCommand: LocalCommand = {
	type: "local",
	name: "login",
	description: "Authenticate with the inference gateway (OAuth 2.0 + PKCE).",
	async execute(input, ctx) {
		// /login status — machine-readable auth state for the desktop app.
		// Never touches the network: reads ~/.svelka/auth.json and reports
		// signed-in/expired state the same way the CLI would treat it.
		if (input.args[0]?.toLowerCase() === "status") {
			const tokens = loadTokens();
			const currentSettings = loadSettings().settings;
			if (!tokens) {
				return {
					content: JSON.stringify({
						signedIn: false,
						expired: false,
						expiresAt: null,
						researchStandard: researchEnabled(currentSettings),
						researchEnhanced: enhancedResearchEnabled(currentSettings),
					}),
				};
			}
			return {
				content: JSON.stringify({
					signedIn: true,
					expired: isExpired(tokens, Date.now()),
					expiresAt: tokens.expires_at,
					researchStandard: researchEnabled(currentSettings),
					researchEnhanced: enhancedResearchEnabled(currentSettings),
				}),
			};
		}

		// The flow is complete; only the concrete nakata.app endpoints are external.
		if (!isOAuthConfigured()) {
			return {
				content:
					"OAuth is not configured. Set SVELKA_OAUTH_AUTHORIZE_URL, " +
					"SVELKA_OAUTH_TOKEN_URL and SVELKA_OAUTH_CLIENT_ID (the nakata.app " +
					"values), then run /login again.",
				isError: true,
			};
		}
		try {
			// A fresh login may be a DIFFERENT account: clear the previous account's
			// entitlement cache first so nothing leaks across accounts (CONTRACT 23).
			clearAccountCaches();
			await loginWithLoopback(loadOAuthConfig(), {
				onAuthorizeUrl: (url) =>
					process.stderr.write(`Open this URL to log in:\n${url}\n`),
			});
			const refreshedSettings = loadSettings().settings;
			if (refreshedSettings.research && typeof refreshedSettings.research === "object") {
				ctx.settings.research = { ...(refreshedSettings.research as Record<string, unknown>) };
			}
			const researchLine = `Research: Standard ${researchEnabled(refreshedSettings) ? "ON" : "OFF"} · Enhanced ${enhancedResearchEnabled(refreshedSettings) ? "ON" : "OFF"}`;
			// Resolve the account from the gateway so the user immediately sees the
			// authenticated account + active plan (not just "token stored"). Secrets
			// are never printed. A resolve failure is reported but login still stands
			// (the token is valid; entitlements can refresh later).
			const outcome = await getAccountState({ forceRefresh: true });
			if ("state" in outcome && outcome.state.authenticated) {
				const { identity, subscription } = outcome.state;
				const who = identity.email ?? identity.accountId;
				const plan = subscriptionIsEntitled(subscription)
					? subscription.plan
					: `${subscription.plan} (${subscription.status})`;
				return { content: `✓ Signed in\n  ${who}\n  ${plan}\n  ${researchLine}` };
			}
			if ("failure" in outcome) {
				return {
					content: `Signed in, but could not resolve the account yet: ${describeGatewayFailure(
						outcome.failure,
					)}\n${researchLine}`,
				};
			}
			return { content: `✓ Signed in.\n${researchLine}` };
		} catch (e) {
			return {
				content: `Login failed: ${e instanceof Error ? e.message : String(e)}`,
				isError: true,
			};
		}
	},
};
