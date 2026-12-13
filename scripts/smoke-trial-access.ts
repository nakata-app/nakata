#!/usr/bin/env bun

// Smoke: Open-source Apache-2.0 access (no trial paywall) + optional account gateway.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	canUseCoding,
	codingLockedMessage,
	resolveCodingAccess,
} from "../src/license/access.ts";
import { canGenerateImage, canUseProFeature } from "../src/license/entitlements.ts";
import { ensureTrialStarted, TRIAL_DAYS, trialStatus } from "../src/license/trial.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

function main(): void {
	const now = 1_700_000_000;
	const envBase: NodeJS.ProcessEnv = {
		...process.env,
		SVELKA_TEST_MACHINE_ID: "smoke-trial-machine",
		SVELKA_SKIP_REVOKE_FETCH: "1",
		SVELKA_SKIP_ONLINE_LEASE: "1",
		SVELKA_DEV: "1",
	};
	delete envBase.SVELKA_LICENSE;
	delete envBase.SVELKA_SKIP_CODING_GATE;

	check("TRIAL_DAYS constant preserved", TRIAL_DAYS === 14);

	const home = mkdtempSync(join(tmpdir(), "svelka-oss-access-"));
	try {
		const a0 = resolveCodingAccess(now, home, { env: envBase });
		check("unstamped open-source coding is allowed", a0.allowed === true && a0.reason === "open_source");
		check("canUseCoding is true without license", canUseCoding(now, home, { env: envBase }) === true);
		check(
			"fallback message explains Apache-2.0 BYOK",
			codingLockedMessage(a0).includes("Apache-2.0"),
		);

		const aSkip = resolveCodingAccess(now, home, {
			env: { ...envBase, SVELKA_SKIP_CODING_GATE: "1", SVELKA_DEV: "1" },
		});
		check("DEV skip stays allowed", aSkip.allowed && aSkip.reason === "skipped");

		ensureTrialStarted(now, home, envBase);
		const localTrial = trialStatus(now + 10, home, false, envBase);
		check("legacy trial helper still stamps", localTrial.active === true);
		const aAfterExpiry = resolveCodingAccess(now + 60 * 86400, home, { env: envBase });
		check("coding remains allowed even past legacy trial period", aAfterExpiry.allowed === true);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}

	check("all local Pro features unlocked on free tier", canUseProFeature("free", "best_of_n") === true);
	check("pro image still enabled", canGenerateImage("pro") === true);
	check("free Flux teaser enabled", canGenerateImage("free") === true);

	const home3 = mkdtempSync(join(tmpdir(), "svelka-account-gateway-"));
	try {
		mkdirSync(join(home3, ".svelka"), { recursive: true });
		writeFileSync(
			join(home3, ".svelka", "auth.json"),
			JSON.stringify({
				access_token: "pst_portable",
				expires_at: 0,
				gateway_base_url: "https://nakata.app/cli-v1",
			}),
			{ mode: 0o600 },
		);
		const account = resolveCodingAccess(now, home3, { env: envBase });
		check(
			"official account gateway resolves account_gateway reason",
			account.allowed === true && account.reason === "account_gateway",
		);

		writeFileSync(
			join(home3, ".svelka", "auth.json"),
			JSON.stringify({
				access_token: "pst_lookalike",
				expires_at: 0,
				gateway_base_url: "https://nakata.app.evil.test/cli-v1",
			}),
			{ mode: 0o600 },
		);
		const lookalike = resolveCodingAccess(now, home3, { env: envBase });
		check("lookalike gateway does not activate account_gateway", lookalike.reason !== "account_gateway");
	} finally {
		rmSync(home3, { recursive: true, force: true });
	}

	console.error(`\nsmoke-trial-access: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
