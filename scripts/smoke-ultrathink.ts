// Smoke: the overthink reasoning-boost detector + token-budget multiplier.
// Pure functions, hermetic.
import { detectUltrathink, ultrathinkMaxTokens } from "../src/agent/ultrathink.ts";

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

// detection
check("'overthink' is detected", detectUltrathink("please overthink this") === true);
check("'over think' (space) is detected", detectUltrathink("over think hard") === true);
check("'ultrathink' is detected", detectUltrathink("please ultrathink this") === true);
check("'ultra think' (space) is detected", detectUltrathink("ultra think hard") === true);
check("'ULTRATHINK' (case) is detected", detectUltrathink("ULTRATHINK now") === true);
// The separator class is [\s-]?, so a hyphenated "ultra-think" must also fire;
// only the no-separator and space forms were exercised.
check("'ultra-think' (hyphen) is detected", detectUltrathink("please ultra-think this") === true);
check("plain prompt is not detected", detectUltrathink("just answer the question") === false);
check("'ultrastructure' is NOT a false positive", detectUltrathink("describe the ultrastructure") === false);
// Trailing word boundary: "ultrathinking" embeds the keyword as a prefix of a
// longer word, so the closing \b must reject it (the ultrastructure case only
// guards the LEADING boundary).
check("'ultrathinking' is NOT a false positive (trailing boundary)", detectUltrathink("I was ultrathinking about it") === false);
check("empty prompt is not detected", detectUltrathink("") === false);

// budget multiplier
check("normal prompt keeps the base budget", ultrathinkMaxTokens(8192, "hi") === 8192);
check("overthink triples the budget", ultrathinkMaxTokens(8192, "overthink") === 24576);
check("ultrathink remains an alias for the same budget", ultrathinkMaxTokens(8192, "ultrathink") === 24576);
check("the boosted budget is capped at 32000", ultrathinkMaxTokens(20000, "overthink") === 32000);

console.error(`\nsmoke-ultrathink: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
