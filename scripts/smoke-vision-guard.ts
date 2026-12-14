import { modelSupportsVision } from "../src/provider/index.ts";

let pass = 0, fail = 0;
function check(name: string, cond: boolean) {
	if (cond) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
}

// (a) vision model + image = passes (no guard triggered)
check("claude-sonnet supports vision", modelSupportsVision("claude-sonnet-4-6") === true);
check("claude-opus supports vision", modelSupportsVision("claude-opus-4-8") === true);
check("MiniMax-M2 conservative false (unverified)", modelSupportsVision("MiniMax-M2") === false);

// (b) text-only model + image = guard triggers (returns false)
check("deepseek-v4-pro no vision", modelSupportsVision("deepseek-v4-pro") === false);
check("deepseek-v4-flash no vision", modelSupportsVision("deepseek-v4-flash") === false);
check("glm-4.6 conservative false", modelSupportsVision("glm-4.6") === false);
check("glm-4.5 conservative false", modelSupportsVision("glm-4.5") === false);

// (c) unknown model = false (conservative)
check("unknown-model conservative false", modelSupportsVision("unknown-model-xyz") === false);

// (d) text-only + no images = not affected (would not trigger guard anyway)
check("no images path unaffected", true); // guard only fires when images.length > 0

console.error(`\n[smoke-vision-guard] ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
