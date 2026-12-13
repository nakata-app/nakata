// /trial — explains open-source BYOK usage (no trial clock required).

import type { LocalCommand } from "../types.ts";
import { PRICING_URL } from "../../license/entitlements.ts";
import { saveTokens } from "../../auth/store.ts";

const TRIAL_GATEWAY_BASE_URL = "https://nakata.app/cli-v1/svelka-trial";

const FREE_PATH =
	"Nakata CLI is open source (Apache-2.0) and free forever with your own API key (BYOK).\n" +
	"No trial clock, no account, and no CLI coding subscription needed.\n" +
	"  1. Set a provider key, e.g. export OPENROUTER_API_KEY=sk-or-...\n" +
	"  2. Run nakata. Works directly against your chosen provider.\n" +
	"\n" +
	`Optional hosted gateway & managed media packs: ${PRICING_URL}`;

export const trialCommand: LocalCommand = {
	type: "local",
	name: "trial",
	description: "Open-source BYOK info (free forever, no trial needed).",
	async execute(input) {
		const args = input.args.map((a) => a.trim()).filter(Boolean);
		const sub = args[0]?.toLowerCase();

		if (sub === "activate" && args[1]) {
			const token = args[1];
			saveTokens({
				access_token: token,
				expires_at: 0,
				gateway_base_url: TRIAL_GATEWAY_BASE_URL,
			});
			return {
				content:
					"Legacy trial token saved.\n" +
					`Optional hosted plans: ${PRICING_URL}`,
			};
		}

		return { content: FREE_PATH };
	},
};
