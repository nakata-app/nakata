#!/usr/bin/env bun
// Smoke: GenerateImage tool registration + looksLikeImageRequest + missing key path.
// Does NOT call live kie.ai.

import { buildRegistry } from "../src/cli/registry-setup.ts";
import {
	GENERATE_IMAGE_TOOL_NAME,
	generateImageTool,
	looksLikeImageRequest,
} from "../src/tools/generate-image.ts";
import type { ToolContext } from "../src/tools/types.ts";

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
	const reg = buildRegistry();
	check("GenerateImage registered", reg.get(GENERATE_IMAGE_TOOL_NAME)?.name === "GenerateImage");
	check("tool name constant", generateImageTool.name === GENERATE_IMAGE_TOOL_NAME);

	check("TR image request", looksLikeImageRequest("bana bir kedi görseli üret"));
	check("EN draw", looksLikeImageRequest("draw a logo for a coffee shop"));
	check("mockup", looksLikeImageRequest("make me a mockup of the landing page"));
	check("plain code no", looksLikeImageRequest("fix the null pointer in main.ts") === false);
	check("empty no", looksLikeImageRequest("") === false);

	const ctx = {
		cwd: "/tmp",
		env: {},
		readFileState: new Map(),
	} as ToolContext;
	// Short prompt still fails before any network.
	const bad = await generateImageTool.execute({ prompt: "ab" }, ctx);
	check("short prompt errors", bad.isError === true);
	// Schema requires prompt — empty fails.
	const empty = await generateImageTool.execute({ prompt: "" }, ctx);
	check("empty prompt errors", empty.isError === true);

	console.error(`\nsmoke-generate-image-tool: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
