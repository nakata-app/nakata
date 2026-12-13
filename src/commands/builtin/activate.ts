// /activate — open browser, approve, license saved. No paste.
//
// 1. PKCE /login (if no valid pst_ token)
// 2. POST https://nakata.app/cli-v1/svelka-license with Bearer
// 3. saveLicenseToken(token)
// 4. Stamp gateway_base_url so paid coding/image requests route through our
//    metered gateway (cli-gateway.js) instead of silently staying BYOK. The
//    OAuth pst_ token from step 1 (login.token) is already a valid gateway
//    bearer token — no separate fetch needed.
//
// If no subscription: opens pricing and tells user to buy then /activate again.

import type { LocalCommand } from "../types.ts";
import { loadOAuthConfig } from "../../auth/oauth.ts";
import { loginWithLoopback, openInBrowser } from "../../auth/login.ts";
import { getValidAccessToken, loadTokens, saveTokens } from "../../auth/store.ts";
import { saveLicenseToken, refreshRevocation } from "../../license/store.ts";
import { PRICING_URL } from "../../license/entitlements.ts";
import { resolveCodingAccess } from "../../license/access.ts";
import { machineFingerprint } from "../../license/machine.ts";

const LICENSE_ISSUE_URL =
	process.env.SVELKA_LICENSE_ISSUE_URL?.trim() ||
	"https://nakata.app/cli-v1/svelka-license";

/** Paid metered gateway (DeepSeek chat + kie.ai images, billed to us). Distinct
 *  from trial.ts's TRIAL_GATEWAY_BASE_URL (free, rate-limited, no license). */
export const PAID_GATEWAY_BASE_URL =
	process.env.SVELKA_PAID_GATEWAY_BASE_URL?.trim() || "https://nakata.app/cli-v1";

async function ensureLoggedIn(
	onUrl: (url: string) => void,
): Promise<{ ok: true; token: string } | { ok: false; error: string }> {
	try {
		const existing = await getValidAccessToken();
		if (existing) return { ok: true, token: existing };
	} catch {
		/* re-login */
	}
	try {
		const tokens = await loginWithLoopback(loadOAuthConfig(), {
			onAuthorizeUrl: (url) => {
				onUrl(url);
				process.stderr.write(
					`\nOpen this link in your browser (or it may open automatically):\n  ${url}\n\nApprove access, then return here.\n`,
				);
			},
		});
		return { ok: true, token: tokens.access_token };
	} catch (e) {
		return {
			ok: false,
			error: e instanceof Error ? e.message : String(e),
		};
	}
}

export const activateCommand: LocalCommand = {
	type: "local",
	name: "activate",
	description:
		"Activate plan via browser: open link → approve → license saved. Alias: /login for auth only.",
	async execute() {
		const lines: string[] = ["Nakata activate", ""];

		// Already paid+licensed? Still make sure the gateway is wired — a
		// license predating this feature (or one activated before this fix)
		// would otherwise stay silently BYOK forever, since this branch used
		// to return before ever reaching the gateway_base_url stamp below.
		const access = resolveCodingAccess();
		if (access.reason === "paid_license") {
			const existing = loadTokens();
			if (existing?.gateway_base_url !== PAID_GATEWAY_BASE_URL) {
				try {
					const token = await getValidAccessToken();
					if (token) {
						saveTokens({
							...existing,
							access_token: token,
							expires_at: existing?.expires_at ?? 0,
							gateway_base_url: PAID_GATEWAY_BASE_URL,
						});
						return {
							content: `Already active: ${access.tier} plan${access.sub ? ` (${access.sub})` : ""}.\nGateway connected (was missing). /credits to check image balance.`,
						};
					}
				} catch {
					/* fall through to the normal "nothing to do" message; a stale
					 * or missing session here just means /login is needed first,
					 * not a hard failure. */
				}
			}
			return {
				content: `Already active: ${access.tier} plan${access.sub ? ` (${access.sub})` : ""}.\nNothing to do. /license for details.`,
			};
		}

		lines.push("Step 1/2 — Sign in with browser…");
		const login = await ensureLoggedIn((url) => {
			openInBrowser(url);
		});
		if (!login.ok) {
			return {
				content: [
					"Browser login failed.",
					`  ${login.error}`,
					"",
					"Fallback: buy at " + PRICING_URL + " then paste token:",
					"  /license <token>",
				].join("\n"),
				isError: true,
			};
		}
		lines.push("  Signed in.");

		// Persist the portable account gateway immediately. License issuance is an
		// offline entitlement layer; it must not be able to strand a valid browser
		// session on a second computer or make that computer ask for a provider key.
		const loggedInTokens = loadTokens();
		saveTokens({
			...loggedInTokens,
			access_token: login.token,
			expires_at: loggedInTokens?.expires_at ?? 0,
			gateway_base_url: PAID_GATEWAY_BASE_URL,
		});

		lines.push("Step 2/2 — Fetching your license…");
		const deviceId = machineFingerprint();
		let res: Response;
		try {
			res = await fetch(LICENSE_ISSUE_URL, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${login.token}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({ device_id: deviceId }),
				signal: AbortSignal.timeout(30_000),
			});
		} catch (e) {
			return {
				content: [
					...lines,
					`  Network error: ${e instanceof Error ? e.message : String(e)}`,
					"",
					`Buy / retry: ${PRICING_URL}`,
					"Or paste token: /license <token>",
				].join("\n"),
				isError: true,
			};
		}

		const body = (await res.json().catch(() => ({}))) as {
			ok?: boolean;
			token?: string;
			tier?: string;
			email?: string;
			error?: { message?: string; pricing_url?: string };
			message?: string;
		};

		if (res.status === 402 || (!body.ok && !body.token)) {
			const msg =
				body.error?.message ||
				"No subscription on this account yet.";
			const price = body.error?.pricing_url || PRICING_URL;
			openInBrowser(price);
			return {
				content: [
					...lines,
					`  ${msg}`,
					"",
					"Opening pricing in your browser.",
					`  ${price}`,
					"",
					"After you pay, run /activate again (no token paste).",
					"Or if you got a token by email: /license <token>",
				].join("\n"),
				isError: true,
			};
		}

		if (!res.ok || !body.token) {
			return {
				content: [
					...lines,
					`  Issue failed (${res.status}): ${body.error?.message || body.message || "unknown"}`,
					"Fallback: /license <token> from email.",
				].join("\n"),
				isError: true,
			};
		}

		const now = Math.floor(Date.now() / 1000);
		const licenseSaved = saveLicenseToken(body.token, now);
		if (licenseSaved) await refreshRevocation().catch(() => {});

		// Route future coding/image requests through our metered gateway
		// (billed to us) instead of leaving the install silently BYOK.
		// Merge onto the existing stored tokens (preserves refresh_token);
		// login.token is the pst_ bearer the gateway already accepts.
		const existingTokens = loadTokens();
		saveTokens({
			...existingTokens,
			access_token: login.token,
			expires_at: existingTokens?.expires_at ?? 0,
			gateway_base_url: PAID_GATEWAY_BASE_URL,
		});

		const after = resolveCodingAccess(now);
		return {
			content: [
				...lines,
				licenseSaved
					? `  License saved: ${body.tier || after.tier}` +
						(body.email ? ` · ${body.email}` : "")
					: "  Account gateway active; offline device license was not stored.",
				"",
				"Done. You can keep using Nakata.",
				after.allowed
					? "  Coding: active"
					: "  Coding still locked — try /license",
				"  WhatsApp (Pro/Team): /whatsapp",
			].join("\n"),
		};
	},
};
