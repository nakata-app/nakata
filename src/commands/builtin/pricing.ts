// /pricing — show open-source BYOK details and optional cloud plans.

import { spawnSync } from "node:child_process";
import type { LocalCommand } from "../types.ts";
import { PRICING_URL } from "../../license/entitlements.ts";
import { formatAccessSummary } from "../../license/access.ts";

function openUrl(url: string): boolean {
	try {
		if (process.platform === "darwin") {
			spawnSync("open", [url], { timeout: 5000 });
			return true;
		}
		if (process.platform === "linux") {
			spawnSync("xdg-open", [url], { timeout: 5000 });
			return true;
		}
		if (process.platform === "win32") {
			spawnSync("cmd", ["/c", "start", "", url], { timeout: 5000 });
			return true;
		}
	} catch {
		/* ignore */
	}
	return false;
}

export const pricingCommand: LocalCommand = {
	type: "local",
	name: "pricing",
	description: "Show open-source BYOK info and optional cloud plans: /pricing [open].",
	async execute(input) {
		const args = input.args.map((a) => a.toLowerCase());
		if (args.includes("buy") || args.includes("open")) {
			const opened = openUrl(PRICING_URL);
			return {
				content: [
					"Nakata CLI is free and open source (Apache-2.0) with your own API keys.",
					`Opening optional hosted cloud & media credits page: ${PRICING_URL}`,
					opened ? "  Browser open requested." : "  Open the URL manually.",
				].join("\n"),
			};
		}

		const lines: string[] = [
			"Nakata CLI — Apache-2.0 Open Source",
			"",
			"Local CLI + BYOK (Free Forever):",
			"  - Full autonomous Director + Zeus/Nest parallel workers",
			"  - Best-of-N worktrees, MCP client/server, hooks, skills, permissions",
			"  - Native computer use, security audit tools, voice, TUI & headless CI",
			"  - Runs directly against your own provider keys (OpenRouter, DeepSeek, OpenAI, Anthropic, Ollama, ...)",
			"",
			"Your access now:",
			...formatAccessSummary(),
			"",
			"Optional Managed Cloud (for teams or no-API-key hosted usage):",
			`  ${PRICING_URL}  ·  /pricing open`,
		];

		return { content: lines.join("\n") };
	},
};
