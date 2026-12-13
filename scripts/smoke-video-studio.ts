#!/usr/bin/env bun

// Smoke: video pricing (×4 margin) + parseVideoArgs + buildVideoInput. No live KIE.

import { parseVideoArgs } from "../src/commands/builtin/video.ts";
import { buildCommandRegistry } from "../src/commands/index.ts";
import { priceQuote, sellUsd, VIDEO_SELL_MULTIPLIER } from "../src/video/pricing.ts";
import { buildVideoInput, parseDuration, realVideoModel } from "../src/video/studio.ts";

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
	check("sell multiplier is 4", VIDEO_SELL_MULTIPLIER === 4);

	const q = priceQuote("seedance", 5, undefined, "720p");
	check("seedance 5s cost > 0", q.costUsd > 0);
	check("seedance 5s sell = 4× cost (ceil cents)", q.sellUsd >= q.costUsd * 4 - 0.01);
	check("margin >= 300%", q.marginPct >= 299.9);

	// Measured floor: seedance-2-fast 480p 5s = 78 KIE cr × $0.01 → $0.78 cost min.
	const q480 = priceQuote("seedance", 5, undefined, "480p");
	check("seedance 480p 5s cost >= measured floor $0.78", q480.costUsd >= 0.78 - 0.001);
	check("seedance 480p 5s sell >= $3.12 (4× floor)", q480.sellUsd >= 3.12 - 0.01);

	const k = priceQuote("kling-pro", 10, undefined, "720p");
	check("kling 10s sell > seedance 5s 720p sell", k.sellUsd > q.sellUsd);

	// ceil with resolution-specific env key
	const forced = sellUsd("seedance", 5, {
		SVELKA_VIDEO_COST_SEEDANCE_720P_USD_PER_SEC: "0.0666",
	} as NodeJS.ProcessEnv, "720p");
	check("sell rounds up to cents", forced === Math.ceil(0.0666 * 5 * 4 * 100) / 100);

	check("real seedance model id", realVideoModel("seedance") === "bytedance/seedance-2");
	check("real kling model id", realVideoModel("kling-pro") === "kling-3.0/video");

	const t2v = buildVideoInput({
		model: "seedance",
		mode: "t2v",
		prompt: "ocean waves",
		duration: 5,
		aspect: "16:9",
	});
	check("seedance t2v has prompt+duration", t2v.prompt === "ocean waves" && t2v.duration === 5);
	check("seedance t2v no first frame", t2v.first_frame_url === undefined);

	const i2v = buildVideoInput({
		model: "kling-pro",
		mode: "i2v",
		prompt: "hero runs",
		imageUrl: "https://example.com/a.jpg",
		duration: 6,
		aspect: "9:16",
	});
	check("kling i2v mode=pro", i2v.mode === "pro");
	check("kling i2v image_urls", Array.isArray(i2v.image_urls) && (i2v.image_urls as string[])[0]?.includes("example.com"));
	check("kling duration string", i2v.duration === "6");

	const multiSeed = buildVideoInput({
		model: "seedance",
		mode: "i2v",
		prompt: "walkthrough",
		imageUrls: ["https://x.co/f.jpg", "https://x.co/r1.jpg", "https://x.co/r2.jpg"],
		duration: 5,
		aspect: "16:9",
	});
	check("seedance multi: first frame from urls[0]", multiSeed.first_frame_url === "https://x.co/f.jpg");
	check(
		"seedance multi: rest go to reference_image_urls",
		Array.isArray(multiSeed.reference_image_urls) && (multiSeed.reference_image_urls as string[]).length === 2,
	);
	const multiKling = buildVideoInput({
		model: "kling-pro",
		mode: "i2v",
		prompt: "hero",
		imageUrl: "https://x.co/first.jpg",
		imageUrls: ["https://x.co/last.jpg", "https://x.co/dropped.jpg"],
		duration: 6,
		aspect: "9:16",
	});
	check(
		"kling multi: image_urls capped at 2 (first+last)",
		Array.isArray(multiKling.image_urls) && (multiKling.image_urls as string[]).length === 2 &&
			(multiKling.image_urls as string[])[1] === "https://x.co/last.jpg",
	);

	check("parseDuration 5", parseDuration("5") === 5);
	check("parseDuration 5s", parseDuration("5s") === 5);

	const p = parseVideoArgs("--model kling-pro --duration 6 --img /tmp/a.jpg dash forward");
	check("parse model kling-pro", p.ok && p.value.model === "kling-pro");
	check("parse duration 6", p.ok && p.value.duration === 6);
	check("parse i2v from --img", p.ok && p.value.mode === "i2v" && p.value.imagePath === "/tmp/a.jpg");
	check("parse prompt", p.ok && p.value.prompt === "dash forward");

	const pMulti = parseVideoArgs("dash --img /tmp/a.jpg --img /tmp/b.jpg --img /tmp/c.jpg");
	check(
		"parse repeatable --img: first is imagePath, rest imagePaths",
		pMulti.ok && pMulti.value.imagePath === "/tmp/a.jpg" &&
			pMulti.value.imagePaths?.length === 2 && pMulti.value.imagePaths[1] === "/tmp/c.jpg",
	);

	const pAssist = parseVideoArgs("--assist a cat walks");
check("parse --assist: boolean flag, doesn't eat the prompt", pAssist.ok && pAssist.value.assist === true && pAssist.value.prompt === "a cat walks");
const pNoAssist = parseVideoArgs("a cat walks");
check("parse without --assist: defaults false", pNoAssist.ok && pNoAssist.value.assist === false);

const p2 = parseVideoArgs("--model seedance a cat walks");
	check("parse seedance t2v", p2.ok && p2.value.mode === "t2v" && p2.value.model === "seedance");
	const pDef = parseVideoArgs("waves crash");
	check("default model is seedance (paid)", pDef.ok && pDef.value.model === "seedance");
	const pFree = parseVideoArgs("--model free waves");
	check("free model rejected", !pFree.ok);

	const bad = parseVideoArgs("--model nope x");
	check("unknown model errors", !bad.ok);

	const reg = buildCommandRegistry();
	check("video command registered", reg.get("video")?.name === "video");

	console.error(`\nsmoke-video-studio: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
