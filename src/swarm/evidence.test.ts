import { expect, test } from "bun:test";
import { evidencePrompt, parseWorkerEvidence } from "./evidence.ts";

test("evidence parser accepts explicit grounded completion", () => {
	const parsed = parseWorkerEvidence(`done
SVELKA_EVIDENCE: {"summary":"checked","claims":[{"claim":"x exists","evidence":["src/x.ts:4"]}],"verification":["read src/x.ts"],"uncertainties":[]}`);
	expect(parsed?.summary).toBe("checked");
	expect(parsed?.claims[0]?.evidence).toEqual(["src/x.ts:4"]);
});

test("evidence parser rejects prose-only and malformed claims", () => {
	expect(parseWorkerEvidence("looks good")).toBeNull();
	expect(parseWorkerEvidence('SVELKA_EVIDENCE: {"summary":"ok","claims":[{"claim":"x"}],"verification":[],"uncertainties":[]}')).toBeNull();
});

test("worker contract forbids invented verification", () => {
	const prompt = evidencePrompt("tests pass");
	expect(prompt).toContain("Never list a check as performed unless you actually performed it");
	expect(prompt).toContain("SVELKA_EVIDENCE:");
});


test("verifier verdict is parsed and invalid verdict fails closed", () => {
	expect(parseWorkerEvidence('SVELKA_EVIDENCE: {"summary":"verified","claims":[{"claim":"ok","evidence":["test"]}],"verification":["test"],"uncertainties":[],"verdict":"pass"}')?.verdict).toBe("pass");
	expect(parseWorkerEvidence('SVELKA_EVIDENCE: {"summary":"verified","claims":[],"verification":[],"uncertainties":[],"verdict":"maybe"}')).toBeNull();
});


test("evidence parser accepts markdown-fenced and trailing-commentary json", () => {
	const fenced = parseWorkerEvidence(`Summary done.
SVELKA_EVIDENCE:
\`\`\`json
{"summary":"checked","claims":[{"claim":"x exists","evidence":["src/x.ts:4"]}],"verification":["read src/x.ts"],"uncertainties":[]}
\`\`\``);
	expect(fenced?.summary).toBe("checked");
	expect(fenced?.claims[0]?.evidence).toEqual(["src/x.ts:4"]);

	const trailing = parseWorkerEvidence(`Done.
SVELKA_EVIDENCE: {"summary":"checked","claims":[{"claim":"x exists","evidence":["src/x.ts:4"]}],"verification":["read src/x.ts"],"uncertainties":[]}
Extra commentary after JSON.`);
	expect(trailing?.summary).toBe("checked");
});

test("verifier prompt uses a valid explicit verdict field", () => {
	const prompt = evidencePrompt("tests pass", true);
	expect(prompt).toContain('"verdict":"pass"');
	expect(prompt).toContain('"verdict":"fail"');
	expect(prompt).not.toContain("pass|fail");
});
