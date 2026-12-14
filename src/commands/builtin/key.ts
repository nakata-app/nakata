// /key — store a BYOK provider key locally (~/.nakata/keys.json, 0600).
//
// Keys are stored strictly on this device and sent directly to the configured
// provider; custom gateway/base-url routing via env is never overridden.
//
// Usage:
//   /key                         → list stored providers
//   /key <provider> <apikey>     → save a key (local only, this device)
//   /key remove <provider>       → remove all keys for a provider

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

export const keyCommand: LocalCommand = {
	type: "local",
	name: "key",
	description:
		"Manage BYOK provider keys (stored locally in ~/.nakata/keys.json, 0600). Usage: /key [<provider> <apikey> | remove <provider>].",
	async execute(input) {
		const [first, second] = input.args;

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

		// /key <provider> <apikey>
		if (first) {
			if (!isKnownProvider(first)) {
				return {
					content: `Unknown provider "${first}". Providers: ${KNOWN_PROVIDERS.join(", ")}`,
					isError: true,
				};
			}
			if (!second) {
				return {
					content: "Usage: /key <provider> <apikey>",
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
