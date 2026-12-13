import type { LocalCommand } from "../types.ts";
import { clearTokens, loadTokens } from "../../auth/store.ts";
import { clearAccountCaches } from "../../account/service.ts";

export const logoutCommand: LocalCommand = {
	type: "local",
	name: "logout",
	description: "Clear stored authentication tokens.",
	async execute() {
		const had = loadTokens() !== null;
		clearTokens();
		// Clear the account entitlement cache too, so no stale Pro survives logout
		// and a later different account can never read this one's cache.
		clearAccountCaches();
		return {
			content: had ? "Logged out. Stored tokens cleared." : "No stored tokens.",
		};
	},
};
