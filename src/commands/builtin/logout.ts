import type { LocalCommand } from "../types.ts";
import { clearTokens, loadTokens } from "../../auth/store.ts";

export const logoutCommand: LocalCommand = {
	type: "local",
	name: "logout",
	description: "Clear stored authentication tokens.",
	async execute() {
		const had = loadTokens() !== null;
		clearTokens();
		return {
			content: had ? "Logged out. Stored tokens cleared." : "No stored tokens.",
		};
	},
};
