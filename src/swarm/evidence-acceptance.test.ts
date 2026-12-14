import { expect, test } from "bun:test";
import { parseWorkerEvidence } from "./evidence.ts";

const valid = {
	summary: "Inspected the fix",
	claims: [{ claim: "The guard exists", evidence: ["src/x.ts:4"] }],
	verification: ["Read src/x.ts"],
	uncertainties: [],
	verdict: "pass",
};
const parse = (value: unknown) => parseWorkerEvidence(`SVELKA_EVIDENCE: ${JSON.stringify(value)}`);

test("positive evidence cannot be vacuous", () => {
	expect(parse({ ...valid, claims: [] })).toBeNull();
	expect(parse({ ...valid, verification: [] })).toBeNull();
	expect(parse({ ...valid, claims: [{ claim: "done", evidence: [] }] })).toBeNull();
	expect(parse({ ...valid, verification: ["   "] })).toBeNull();
	expect(parse({ ...valid, claims: [{ claim: "done", evidence: [""] }] })).toBeNull();
});

test("pass cannot coexist with unresolved uncertainty", () => {
	expect(parse({ ...valid, uncertainties: ["Tests were not executed"] })).toBeNull();
	expect(parse({ ...valid, claims: [{ ...valid.claims[0], uncertainty: "not verified" }] })).toBeNull();
});

test("explicit failure without performed checks remains reportable", () => {
	const failed = { summary: "Could not run checks", claims: [], verification: [], uncertainties: ["tool unavailable"], verdict: "fail" };
	expect(parse(failed)?.verdict).toBe("fail");
});

test("valid evidence and ordinary worker reports remain compatible", () => {
	expect(parse(valid)?.verdict).toBe("pass");
	expect(parse({ ...valid, verdict: undefined, uncertainties: ["live deployment not checked"] })).not.toBeNull();
	expect(parse(null)).toBeNull();
	expect(parse([])).toBeNull();
	expect(parseWorkerEvidence("Done")).toBeNull();
});
