#!/usr/bin/env bun
// Smoke: free Flux multi-provider (HF + Pollinations). Live with --live.

import {
	freeImageStrategy,
	generateFreeFlux,
	hfToken,
	pollinationsUrl,
	sizeForAspect,
} from "../src/image/flux-free.ts";
import { generate } from "../src/image/studio.ts";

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

async function main(): Promise<void> {
	const s = sizeForAspect("16:9", "1K");
	check("16:9 1K width 1024", s.width === 1024);
	check("16:9 height multiple of 8", s.height % 8 === 0 && s.height < s.width);

	const url = pollinationsUrl("a red cube", 512, 512, "flux");
	check("pollinations url host", url.includes("image.pollinations.ai/prompt/"));
	check("pollinations encodes prompt", url.includes("a%20red%20cube") || url.includes("red"));
	check("pollinations has model=flux", url.includes("model=flux"));
	check("default strategy auto", freeImageStrategy({}) === "auto");
	check(
		"env forces pollinations",
		freeImageStrategy({ SVELKA_FREE_IMAGE_PROVIDER: "pollinations" } as NodeJS.ProcessEnv) ===
			"pollinations",
	);

	try {
		await generate({
			model: "flux",
			mode: "i2i",
			prompt: "x",
			imageUrls: ["https://example.com/a.jpg"],
			aspect: "16:9",
			resolution: "1K",
			key: "unused",
			open: false,
		});
		check("flux i2i throws", false);
	} catch (e) {
		check(
			"flux i2i throws HF-only message",
			e instanceof Error && e.message.includes("text-to-image only"),
		);
	}

	if (process.argv.includes("--live")) {
		// Pollinations only (no key)
		const r = await generateFreeFlux({
			prompt: "a simple red cube on white background, product photo",
			aspect: "16:9",
			resolution: "1K",
			provider: "pollinations",
			open: false,
			outDir: "/tmp/svelka-flux-smoke",
		});
		check("live pollinations provider", r.provider === "pollinations");
		check("live pollinations path", r.path.includes("flux-pollinations"));
		const { statSync } = await import("node:fs");
		check("live pollinations non-empty", statSync(r.path).size > 1000);
		console.error(`  pollinations file: ${r.path}`);

		if (hfToken()) {
			const h = await generateFreeFlux({
				prompt: "a simple blue sphere on white background",
				aspect: "16:9",
				provider: "huggingface",
				open: false,
				outDir: "/tmp/svelka-flux-smoke",
			});
			check("live hf provider", h.provider === "huggingface");
			check("live hf non-empty", statSync(h.path).size > 1000);
			console.error(`  hf file: ${h.path}`);
		} else {
			console.error("  (skip live HF; no HF_TOKEN)");
		}
	} else {
		console.error("  (skip live; pass --live to hit Pollinations/HF)");
	}

	console.error(`\nsmoke-flux-free: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
