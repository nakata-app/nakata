// /key — store a BYOK provider key locally (~/.nakata/keys.json, 0600).
//
// A stored key for the active provider (SVELKA_PROVIDER) unlocks coding via
// resolveCodingAccess's byok_key reason — no trial clock, no license. The key
// is used directly against the provider; custom gateway/base-url routing via
// env is never overridden.
//
// Usage:
//   /key                              → list stored providers
//   /key <provider> <apikey>          → save a key (local only, this device)
//   /key <provider> <apikey> --account → ALSO associate the key with your
//                                        signed-in Pistachio account, so any
//                                        other device signed into the SAME
//                                        account can use this provider through
//                                        the trusted gateway WITHOUT ever
//                                        receiving the raw key. Requires
//                                        /login first. This is an explicit,
//                                        opt-in upload: a key saved without
//                                        --account never leaves this device.
//   /key remove <provider>            → remove all keys for a provider

import type { LocalCommand } from "../types.ts";
import {
	KNOWN_PROVIDERS,
	isKnownProvider,
	keystoreKeys,
	saveKeystoreKey,
	removeKeystoreProvider,
	listKeystoreProviders,
	customBaseUrlSet,
} from "../../provider/keystore.ts";
import { provisionProviderCredential } from "../../account/credential-provisioning.ts";

export const keyCommand: LocalCommand = {
	type: "local",
	name: "key",
	description:
		"Manage BYOK provider keys (stored in ~/.nakata/keys.json, 0600). Usage: /key [<provider> <apikey> [--account] | remove <provider>]. A local key for the active provider unlocks single-agent coding forever on the free tier using your own quota (no trial clock, no license required). --account also associates it with your signed-in account for cross-device use.",
	async execute(input) {
		const hasAccountFlag = input.args.includes("--account");
		const positional = input.args.filter((a) => a !== "--account");
		const [first, second] = positional;

		// /key remove <provider>
		if (first === "remove") {
			if (!second || !isKnownProvider(second)) {
				return {
					content: `Usage: /key remove <provider>\nProviders: ${KNOWN_PROVIDERS.join(", ")}`,
					isError: true,
				};
			}
			const removed = removeKeystoreProvider(second);
			return {
				content: removed
					? `Removed stored keys for ${second}.`
					: `No stored keys for ${second}.`,
			};
		}

		// /key <provider> <apikey> [--account]
		if (first) {
			if (!isKnownProvider(first)) {
				return {
					content: `Unknown provider "${first}". Providers: ${KNOWN_PROVIDERS.join(", ")}`,
					isError: true,
				};
			}
			if (!second) {
				return {
					content: hasAccountFlag
						? "Usage: /key <provider> <apikey> --account"
						: "Usage: /key <provider> <apikey>",
					isError: true,
				};
			}
			saveKeystoreKey(first, second);
			const count = keystoreKeys(first).length;
			const lines = [
				`Saved BYOK key for ${first} (${count} key${count === 1 ? "" : "s"} stored).`,
				`Set SVELKA_PROVIDER=${first} so the key is used for model inference.`,
			];
			if (customBaseUrlSet(process.env)) {
				lines.push(
					"Note: OPENAI_BASE_URL / SVELKA_GATEWAY_BASE_URL is set — the gateway route takes precedence; the local key will not silently override it.",
				);
			}
			// EXPLICIT opt-in only: --account uploads the key to the account gateway
			// so another device signed into the SAME account can use this provider
			// without ever receiving the raw key. Never uploaded implicitly — a
			// plain /key save stays local-only, exactly as before this flag existed.
			if (hasAccountFlag) {
				const result = await provisionProviderCredential(first, second);
				if (result.ok) {
					lines.push(
						`Account-managed: this key is now associated with your signed-in account. Any other device signed into the same account can use ${first} through the gateway without re-entering it.`,
					);
				} else {
					lines.push(
						`Account provisioning FAILED: ${result.error}`,
						"The key is saved locally on this device only; other devices will not gain access to it.",
					);
					return { content: lines.join("\n"), isError: true };
				}
			}
			return { content: lines.join("\n") };
		}

		// /key → status
		const stored = listKeystoreProviders();
		if (stored.length === 0) {
			return {
				content: `No BYOK keys stored. Usage: /key <provider> <apikey>\nProviders: ${KNOWN_PROVIDERS.join(", ")}`,
			};
		}
		const active = process.env.SVELKA_PROVIDER?.trim().toLowerCase();
		const lines = [
			"Stored BYOK keys:",
			...stored.map((p) => {
				const keys = keystoreKeys(p as never);
				const marker = p === active ? " (active via SVELKA_PROVIDER)" : "";
				return `  ${p}: ${keys.length} key${keys.length === 1 ? "" : "s"}${marker}`;
			}),
		];
		if (active && !stored.includes(active)) {
			lines.push(
				`Note: SVELKA_PROVIDER=${active} has no stored key — save one with /key ${active} <apikey>.`,
			);
		}
		if (customBaseUrlSet(process.env)) {
			lines.push(
				"Note: a custom gateway/base-url is set in env; it takes precedence over local keys.",
			);
		}
		return { content: lines.join("\n") };
	},
};
