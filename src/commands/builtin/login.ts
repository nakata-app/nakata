import type { LocalCommand } from "../types.ts";
import {
	isOAuthConfigured,
	loadNakataGoOAuthConfig,
	loadOAuthConfig,
	NAKATA_GO_GATEWAY_BASE_URL,
} from "../../auth/oauth.ts";
import { loginWithLoopback } from "../../auth/login.ts";
import { isExpired, loadTokens } from "../../auth/store.ts";

interface GatewayUsageWindow {
	pct?: number;
	used_usd?: number;
	cap_usd?: number;
}

interface GatewayUsageResponse {
	plan?: string;
	model?: string;
	context_window?: number;
	windows?: {
		five_hour?: GatewayUsageWindow;
		weekly?: GatewayUsageWindow;
		monthly?: GatewayUsageWindow;
	};
	error?: { message?: string };
}

export const loginCommand: LocalCommand = {
	type: "local",
	name: "login",
	description: "Authenticate with Nakata Go (/login go) or a configured OAuth gateway.",
	async execute(input) {
		const sub = input.args[0]?.toLowerCase() ?? "";
		if (sub === "status") {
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
					gatewayBaseUrl: tokens.gateway_base_url ?? null,
				}),
			};
		}

		if (sub === "usage") {
			const tokens = loadTokens();
			if (!tokens || isExpired(tokens, Date.now())) {
				return {
					content: "Not signed in (or token expired). Run /login go to sign in with Nakata Go.",
					isError: true,
				};
			}
			const base = (
				process.env.SVELKA_GATEWAY_BASE_URL?.trim() ||
				tokens.gateway_base_url ||
				NAKATA_GO_GATEWAY_BASE_URL
			).replace(/\/+$/, "");
			try {
				const res = await fetch(`${base}/usage`, {
					headers: { Authorization: `Bearer ${tokens.access_token}` },
				});
				const data = (await res.json().catch(() => ({}))) as GatewayUsageResponse;
				if (!res.ok) {
					return {
						content: `Gateway usage failed (${res.status}): ${data.error?.message ?? "unknown error"}`,
						isError: true,
					};
				}
				const fmtPct = (w?: GatewayUsageWindow) =>
					typeof w?.pct === "number" ? `${w.pct.toFixed(1)}%` : "n/a";
				const ctxLabel = data.context_window
					? `${Math.round(data.context_window / 1024)}k ctx`
					: "";
				return {
					content: [
						`Nakata Go (${data.plan ?? "active"}) · ${data.model ?? "deepseek-v4.1-flash"}${ctxLabel ? ` (${ctxLabel})` : ""}`,
						`  5-hour window:  ${fmtPct(data.windows?.five_hour)}`,
						`  Weekly window:  ${fmtPct(data.windows?.weekly)}`,
						`  Monthly window: ${fmtPct(data.windows?.monthly)}`,
					].join("\n"),
				};
			} catch (e) {
				return {
					content: `Gateway usage request failed: ${e instanceof Error ? e.message : String(e)}`,
					isError: true,
				};
			}
		}

		if (sub === "go" || sub === "nakata") {
			try {
				await loginWithLoopback(loadNakataGoOAuthConfig(), {
					gatewayBaseUrl: NAKATA_GO_GATEWAY_BASE_URL,
					onAuthorizeUrl: (url) =>
						process.stderr.write(`Open this URL to sign in to Nakata Go:\n${url}\n`),
				});
				return {
					content:
						"✓ Signed in to Nakata Go (https://nakata.app/cli-v1). DeepSeek V4.1 Flash (1M context) is ready — check quota anytime with /login usage.",
				};
			} catch (e) {
				return {
					content: `Login failed: ${e instanceof Error ? e.message : String(e)}`,
					isError: true,
				};
			}
		}

		if (!isOAuthConfigured()) {
			return {
				content:
					"Run /login go to sign in with Nakata Go (nakata.app), or set SVELKA_OAUTH_AUTHORIZE_URL, " +
					"SVELKA_OAUTH_TOKEN_URL, SVELKA_OAUTH_CLIENT_ID, and SVELKA_GATEWAY_BASE_URL " +
					"for a self-hosted inference gateway, or configure an API key with /key.",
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
