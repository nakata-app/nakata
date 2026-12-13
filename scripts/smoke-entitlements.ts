#!/usr/bin/env bun
// Smoke test for tier -> entitlement map (paid default + legacy + coding + free Flux + video).

import {
	activeEntitlementsProfile,
	canGenerateImage,
	canGenerateVideo,
	canUseImageModel,
	canUseVideoModel,
	entitlementsFor,
	imageLockedMessage,
	LEGACY_ENTITLEMENTS,
	PAID_ENTITLEMENTS,
	PRICING_URL,
	resolutionAllowed,
	videoLockedMessage,
} from "../src/license/entitlements.ts";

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
	const paidEnv = { SVELKA_ENTITLEMENTS_PROFILE: "paid" } as NodeJS.ProcessEnv;
	check("default profile is paid", activeEntitlementsProfile({}) === "paid");

	const free = entitlementsFor("free", paidEnv);
	check("paid free: flux only", free.imageModels.length === 1 && free.imageModels[0] === "flux");
	check("paid free: monthly null (daily free-quota enforces)", free.monthlyImageQuota === null);
	check("paid free: can generate flux", canGenerateImage("free", paidEnv) === true);
	check("paid free: flux allowed", canUseImageModel("free", "flux", paidEnv) === true);
	check("paid free: no video", canGenerateVideo("free", paidEnv) === false);

	const coding = entitlementsFor("coding", paidEnv);
	check("paid coding: flux teaser", coding.imageModels.includes("flux"));
	check("paid coding: can generate flux", canGenerateImage("coding", paidEnv) === true);
	check("paid coding: video via image packs", canGenerateVideo("coding", paidEnv) === true);

	const pro = entitlementsFor("pro", paidEnv);
	check("paid pro: includes flux + paid", pro.imageModels.includes("flux") && pro.imageModels.includes("nakata-pro"));
	check("paid pro: quota 50", pro.monthlyImageQuota === 50);
	check("paid pro: 4K", resolutionAllowed("pro", "4K", paidEnv) === true);
	check("paid pro: video on", canGenerateVideo("pro", paidEnv) === true);
	check("paid pro: seedance+kling", canUseVideoModel("pro", "seedance", paidEnv) && canUseVideoModel("pro", "kling-pro", paidEnv));

	const team = entitlementsFor("team", paidEnv);
	check("paid team: quota 100", team.monthlyImageQuota === 100);
	check("paid team: team on", team.team === true);
	check("paid team: video on (shared credit pool, no seconds quota)", canGenerateVideo("team", paidEnv) === true);

	const legEnv = { SVELKA_ENTITLEMENTS_PROFILE: "legacy" } as NodeJS.ProcessEnv;
	check("legacy free teaser 10", entitlementsFor("free", legEnv).monthlyImageQuota === 10);
	check("legacy pro 300", entitlementsFor("pro", legEnv).monthlyImageQuota === 300);

	check("PAID free monthly null", PAID_ENTITLEMENTS.free.monthlyImageQuota === null);
	check("LEGACY has coding key", LEGACY_ENTITLEMENTS.coding !== undefined);
	check("pricing url", PRICING_URL.includes("nakata.app"));
	check("locked message mentions flux or Pro", /flux|Pro\/Team/i.test(imageLockedMessage("free")));
	check("free cannot use nakata-pro", canUseImageModel("free", "nakata-pro", paidEnv) === false);
	check("video locked points to the Coding plan (Pro/Team are retired)", videoLockedMessage("free").includes("Coding plan") && !videoLockedMessage("free").includes("Pro/Team"));
	check("video locked never says kie", !/kie/i.test(videoLockedMessage("free")));

	console.error(`\nsmoke-entitlements: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
