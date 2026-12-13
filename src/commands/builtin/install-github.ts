import type { LocalCommand } from "../types.ts";

// GitHub App installation URL. The real App slug/client is filled once the
// GitHub App is published. Controlled via env so no rebuild is needed.
function getInstallUrl(): string {
	const custom = process.env.SVELKA_GITHUB_APP_INSTALL_URL;
	if (custom) return custom;
	const slug = process.env.SVELKA_GITHUB_APP_SLUG ?? "svelka";
	return `https://github.com/apps/${slug}/installations/new`;
}

export const installGithubCommand: LocalCommand = {
	type: "local",
	name: "install-github",
	description: "Install the Nakata GitHub App to enable PR review and repo access.",
	async execute() {
		const url = getInstallUrl();
		return {
			content: [
				"Install the Nakata GitHub App:",
				"",
				`  ${url}`,
				"",
				"After installation Nakata can:",
				"  /review-pr       comment on pull requests",
				"  /pr-comments     fetch and display PR comments",
				"  /commit          push commits via the API",
				"",
				"The App requests only the minimum permissions needed (read/write on " +
					"code, pull-requests, and issues). No org-wide access.",
			].join("\n"),
		};
	},
};
