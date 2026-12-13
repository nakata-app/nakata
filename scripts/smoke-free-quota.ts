#!/usr/bin/env bun
// Smoke: daily free image quota (default 100/day). Uses temp HOME.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_DAILY_FREE_IMAGE_LIMIT,
	dailyFreeImageLimit,
	freeImageQuotaStatus,
	refundFreeImageSlot,
	todayKey,
	tryConsumeFreeImageSlot,
} from "../src/image/free-quota.ts";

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
	const home = mkdtempSync(join(tmpdir(), "svelka-quota-"));
	const env = {
		HOME: home,
		SVELKA_FREE_IMAGE_DAILY_LIMIT: "3",
	} as NodeJS.ProcessEnv;

	check("default limit is 25", DEFAULT_DAILY_FREE_IMAGE_LIMIT === 25);
	check("env limit 3", dailyFreeImageLimit(env) === 3);
	check("today key format", /^\d{4}-\d{2}-\d{2}$/.test(todayKey()));

	let s = freeImageQuotaStatus(env);
	check("fresh remaining 3", s.remaining === 3 && s.used === 0 && s.ok);

	const a = tryConsumeFreeImageSlot(env);
	check("consume 1 ok", a.ok && a.status.used === 1 && a.status.remaining === 2);
	tryConsumeFreeImageSlot(env);
	tryConsumeFreeImageSlot(env);
	const blocked = tryConsumeFreeImageSlot(env);
	check("4th blocked", !blocked.ok && blocked.status.used === 3);
	check("block message mentions daily", !blocked.ok && blocked.message.includes("daily limit"));

	refundFreeImageSlot(env);
	s = freeImageQuotaStatus(env);
	check("refund frees one", s.used === 2 && s.remaining === 1 && s.ok);

	const again = tryConsumeFreeImageSlot(env);
	check("after refund can consume", again.ok === true);

	// day rollover
	const env2 = { ...env, HOME: mkdtempSync(join(tmpdir(), "svelka-quota2-")) } as NodeJS.ProcessEnv;
	env2.SVELKA_FREE_IMAGE_DAILY_LIMIT = "2";
	tryConsumeFreeImageSlot(env2);
	tryConsumeFreeImageSlot(env2);
	const tomorrow = new Date();
	tomorrow.setDate(tomorrow.getDate() + 1);
	const next = freeImageQuotaStatus(env2, tomorrow);
	check("next day resets used to 0", next.used === 0 && next.remaining === 2 && next.ok);

	rmSync(home, { recursive: true, force: true });
	rmSync(env2.HOME!, { recursive: true, force: true });

	console.error(`\nsmoke-free-quota: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
