// Status helper for TUI banner, boot line, and /status.
// Open-source Apache-2.0 release: no trial clock warnings, no paywall banners.

import { homedir } from "node:os";
import { resolveCodingAccess, type CodingAccess } from "./access.ts";
import { type TrialNotifyKind } from "./trial-notify.ts";

export type WarningLevel = "none" | "info" | "warn" | "critical" | "locked";

export interface TrialWarning {
	level: WarningLevel;
	/** One-line boot / status. */
	line: string;
	/** Multi-line TUI banner (empty in open-source builds). */
	banner: string;
	/** Notify kind to fire once (null in open-source builds). */
	notifyKind: TrialNotifyKind | null;
	daysRemaining: number;
	access: CodingAccess;
}

export function getTrialWarning(
	nowSeconds: number = Math.floor(Date.now() / 1000),
	home: string = homedir(),
	opts: { startTrial?: boolean } = {},
): TrialWarning {
	const access = resolveCodingAccess(nowSeconds, home, {
		startTrial: opts.startTrial === true,
	});

	let line = "Open Source (Apache-2.0 · BYOK)";
	if (access.reason === "paid_license") {
		line = `Plan: ${access.tier} (cloud)`;
	} else if (access.reason === "account_gateway") {
		line = "Plan: nakata.app account gateway";
	} else if (access.reason === "skipped") {
		line = "Coding gate skipped (dev)";
	}

	return {
		level: "none",
		line,
		banner: "",
		notifyKind: null,
		daysRemaining: access.trial.daysRemaining,
		access,
	};
}

/** No-op in open-source builds (no background webhooks or notification spam). */
export async function maybeFireTrialNotify(
	_warning: TrialWarning,
	_home: string = homedir(),
): Promise<void> {}
