import type { LocalCommand } from "../types.ts";
import {
	describeGatewayFailure,
	getAccountState,
} from "../../account/service.ts";
import { subscriptionIsEntitled } from "../../account/types.ts";

// Account status surface (CONTRACT 13). Resolves the account from the gateway
// through the device session and prints a compact, SECRET-FREE summary: account,
// plan, status, entitlements. `/whoami refresh` forces a gateway re-resolve
// (bypassing a fresh cache) so an upgrade/cancellation is picked up on demand.
export const whoamiCommand: LocalCommand = {
	type: "local",
	name: "whoami",
	description: "Show the signed-in Pistachio account, plan, and entitlements.",
	async execute(input) {
		const forceRefresh = input.args[0]?.toLowerCase() === "refresh";
		const outcome = await getAccountState({ forceRefresh });

		if ("failure" in outcome) {
			return { content: describeGatewayFailure(outcome.failure), isError: true };
		}
		const state = outcome.state;
		if (!state.authenticated) {
			if (input.args[0]?.toLowerCase() === "json") {
				return { content: JSON.stringify({ authenticated: false }) };
			}
			return {
				content: "Not signed in. Run /login to authenticate with Pistachio.",
			};
		}

		const { identity, subscription, entitlements, source } = state;
		const entitled = subscriptionIsEntitled(subscription);
		// Machine-readable, secret-free: the desktop app's account row.
		if (input.args[0]?.toLowerCase() === "json") {
			return {
				content: JSON.stringify({
					authenticated: true,
					email: identity.email ?? null,
					plan: subscription.plan,
					status: subscription.status,
					entitled,
				}),
			};
		}
		const lines = [
			"Account",
			`  ${identity.email ?? identity.accountId}`,
			"",
			"Plan",
			`  ${subscription.plan}${entitled ? "" : " (not active)"}`,
			"",
			"Status",
			`  ${subscription.status}`,
			"",
			"Session",
			"  This device authenticated",
		];
		if (entitlements.features.length) {
			lines.push("", "Entitlements", ...entitlements.features.map((f) => `  ${f}`));
		}
		if (entitlements.providerAccess.length) {
			lines.push(
				"",
				"Gateway providers",
				`  ${entitlements.providerAccess.join(", ")}`,
			);
		}
		// Diagnostics only; never authoritative on its own.
		lines.push("", `  (resolved from ${source})`);
		return { content: lines.join("\n") };
	},
};
