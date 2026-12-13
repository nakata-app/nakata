#!/usr/bin/env bun
// Open-source status helper + trial lock idempotency checks.

import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureTrialStarted, TRIAL_14_FROM, TRIAL_SECONDS, withTrialLock } from "../src/license/trial.ts";
import {
	readTrialNotifyState,
	recordTrialNotify,
	setTrialNotifyEmail,
} from "../src/license/trial-notify.ts";
import { getTrialWarning } from "../src/license/trial-warnings.ts";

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
	const home = mkdtempSync(join(tmpdir(), "svelka-warn-"));
	const now = TRIAL_14_FROM + 86400;
	try {
		ensureTrialStarted(now, home);
		const mid = getTrialWarning(now + 3 * 86400, home, { startTrial: false });
		check("open-source warning level is none", mid.level === "none");
		check("open-source status line mentions Apache-2.0", mid.line.includes("Apache-2.0"));
		check("open-source banner is empty", mid.banner === "");
		check("open-source notifyKind is null", mid.notifyKind === null);

		const dead = getTrialWarning(now + TRIAL_SECONDS + 10, home, {
			startTrial: false,
		});
		check("never locks after legacy trial expiry", dead.level === "none" && dead.access.allowed === true);
		check("no paywall banner after expiry", dead.banner === "" && dead.notifyKind === null);

		check("email set ok", setTrialNotifyEmail("a@b.co", home) === true);
		check("email reject bad", setTrialNotifyEmail("not-an-email", home) === false);
		check("email stored", readTrialNotifyState(home).email === "a@b.co");

		recordTrialNotify("trial_7d", home);
		check("notify flag set", readTrialNotifyState(home).trial_7d === true);

		const lockPath = join(home, ".svelka", "trial.lock");
		withTrialLock(home, () => {
			check("trial lock acquired", existsSync(lockPath));
			withTrialLock(home, () => {});
			check("timed-out writer preserves lock owner", existsSync(lockPath));
		});
		check("trial lock released by owner", !existsSync(lockPath));
		withTrialLock(home, () => {
			writeFileSync(join(lockPath, "owner"), "replacement-owner");
		});
		check("old owner cannot remove replacement lock", existsSync(lockPath));
		rmSync(lockPath, { recursive: true, force: true });
	} finally {
		rmSync(home, { recursive: true, force: true });
	}

	console.error(`\nsmoke-trial-warnings: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
