import type { LocalCommand } from "../types.ts";
import { execFile, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { SVELKA_VERSION } from "../../version.ts";
import { nakataEnv } from "../../compat/nakata-env.ts";
import { order } from "../../utils/semver.ts";

// /upgrade -- self-update.
// Nakata ships through the `nakata-cli` npm wrapper package (formerly `svelka-cli`, last published
// at 0.1.22); updating means pulling the latest wrapper and its platform-specific native dependency
// from npm.
// When Nakata is run from a git checkout (the dev/live-source path) there is no
// npm package to bump, so it says so honestly instead of faking an update.

export const UPGRADE_PACKAGE = "nakata-cli";
// Both names publish the same wrapper. An install keeps updating from the package it came
// from: `nakata-cli` and `svelka-cli` both own the `nakata` bin link, so `npm install -g`
// of the other one fails with EEXIST. Only these names are honoured because the value ends
// up in `npm install -g`.
const KNOWN_WRAPPER_PACKAGES = new Set(["nakata-cli", "svelka-cli"]);

/** Package this process was installed from. The npm wrapper exports its own package name
 *  (NAKATA_WRAPPER_PACKAGE); anything unknown or unset falls back to UPGRADE_PACKAGE. */
export function upgradePackage(env: NodeJS.ProcessEnv = process.env): string {
	const fromWrapper = nakataEnv("WRAPPER_PACKAGE", env);
	return fromWrapper && KNOWN_WRAPPER_PACKAGES.has(fromWrapper) ? fromWrapper : UPGRADE_PACKAGE;
}
// The compiled local binary receives this at build time. Unlike the npm wrapper
// it cannot set the npm-wrapper marker itself, so the source root is
// the explicit capability marker for local self-upgrade.
const LOCAL_SOURCE_ROOT = process.env.SVELKA_SOURCE_ROOT;

export function upgradeDecision(current: string, latest: string): "upgrade" | "current" | "ahead" {
	const comparison = order(current, latest);
	if (comparison < 0) return "upgrade";
	if (comparison > 0) return "ahead";
	return "current";
}

function npmLatest(): string | null {
	const r = spawnSync("npm", ["view", upgradePackage(), "version"], { encoding: "utf8", timeout: 20_000 });
	if (r.status !== 0) return null;
	const v = (r.stdout ?? "").trim();
	return /^\d+\.\d+\.\d+/.test(v) ? v : null;
}

// Async twin of npmLatest(): same "npm view" probe, but via the non-blocking
// execFile callback API instead of spawnSync. Used by the startup notice
// (checkForUpdate) which must never stall the TUI event loop while it waits
// on a network round-trip to the npm registry.
function npmLatestAsync(): Promise<string | null> {
	return new Promise((resolve) => {
		execFile(
			"npm",
			["view", upgradePackage(), "version"],
			{ encoding: "utf8", timeout: 20_000 },
			(err, stdout) => {
				if (err) return resolve(null);
				const v = (stdout ?? "").trim();
				resolve(/^\d+\.\d+\.\d+/.test(v) ? v : null);
			},
		);
	});
}

/**
 * Startup update probe: resolves to a one-line notice when a newer published
 * version exists, or null when up-to-date / unreachable / not an npm install.
 * Genuinely non-blocking (execFile, not spawnSync) so the TUI boot path can
 * fire this and keep rendering while the npm registry round-trip is in
 * flight instead of freezing startup on it.
 */
export async function checkForUpdate(): Promise<string | null> {
	if (nakataEnv("INSTALLED_VIA_NPM_WRAPPER") !== "1") return null;
	const latest = await npmLatestAsync();
	if (latest === null) return null;
	const decision = upgradeDecision(SVELKA_VERSION, latest);
	if (decision !== "upgrade") return null;
	return `Nakata ${latest} is available (you have ${SVELKA_VERSION}). Run /upgrade to update.`;
}
export async function latestVersionFromRegistry(): Promise<string | null> {
	if (nakataEnv("INSTALLED_VIA_NPM_WRAPPER") !== "1") return null;
	return npmLatestAsync();
}

export const upgradeCommand: LocalCommand = {
	type: "local",
	name: "upgrade",
	description: "Update Nakata to the latest published version (npm install only).",
	async execute() {
		const installedViaNpm = nakataEnv("INSTALLED_VIA_NPM_WRAPPER") === "1";
		const current = SVELKA_VERSION;

		if (!installedViaNpm && LOCAL_SOURCE_ROOT && existsSync(`${LOCAL_SOURCE_ROOT}/scripts/build-svelka.sh`)) {
			const pulled = spawnSync("git", ["-C", LOCAL_SOURCE_ROOT, "pull", "--ff-only"], {
				encoding: "utf8",
				timeout: 180_000,
			});
			if (pulled.status !== 0) {
				return { isError: true, content: `Local update could not pull the latest source (current ${current}).\n${(pulled.stderr ?? pulled.stdout ?? "").trim().slice(0, 500)}\nResolve local changes or network access, then run /upgrade again.` };
			}
			const built = spawnSync("bash", ["scripts/build-svelka.sh"], { cwd: LOCAL_SOURCE_ROOT, encoding: "utf8", timeout: 600_000 });
			if (built.status !== 0) {
				return { isError: true, content: `Local update pulled source but build failed.\n${(built.stderr ?? built.stdout ?? "").trim().slice(-800)}` };
			}
			return { content: "Updated local Nakata source and rebuilt the binary. Restart nakata to use the new version." };
		}

		if (!installedViaNpm) {
			return {
				content:
					`Nakata is running from a git checkout (current ${current}), not the npm package.\n` +
					`Update with:  git pull   (in the Nakata repo)\n` +
					`/upgrade self-updates only when Nakata was installed via "npm install -g ${upgradePackage()}".`,
			};
		}

		const latest = npmLatest();
		if (latest === null) {
			return {
				isError: true,
				content: `Could not reach the npm registry to check for updates (current ${current}). Try again, or: npm install -g ${upgradePackage()}@latest`,
			};
		}
		const decision = upgradeDecision(current, latest);
		if (decision === "current") {
			return { content: `Nakata is up to date (${current}).` };
		}
		if (decision === "ahead") {
			return { content: `Nakata ${current} is newer than the latest published version (${latest}); no downgrade performed.` };
		}

		// A newer version exists: install it.
		const pkg = upgradePackage();
		const r = spawnSync("npm", ["install", "-g", `${pkg}@latest`], {
			encoding: "utf8",
			timeout: 180_000,
		});
		if (r.status !== 0) {
			const err = (r.stderr ?? "").trim();
			// A leftover svelka-cli install owns the `nakata` bin link nakata-cli wants.
			const binConflict = pkg === "nakata-cli" && /EEXIST/.test(err);
			return {
				isError: true,
				content:
					`Update ${current} -> ${latest} failed.\n` +
					`${err.slice(0, 400)}\n` +
					(binConflict ? `An older "svelka-cli" install already owns the nakata command. Run: npm uninstall -g svelka-cli && npm install -g nakata-cli\n` : "") +
					`Run manually: npm install -g ${pkg}@latest`,
			};
		}
		return { content: `Updated Nakata ${current} -> ${latest}. Restart nakata to use the new version.` };
	},
};
