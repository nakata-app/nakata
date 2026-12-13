#!/usr/bin/env bun
// Unit smoke for the HMAC license/trial seals (previously untested). These
// raise the cost of a casual trial.json edit or license.bind swap: a tampered
// startedAt / machineId / licenseId must not reproduce the seal, and the
// comparison must be constant-time (length-checked, timingSafeEqual). Purely
// deterministic (embedded key), no key material needed.

import { bindSeal, sealsEqual, trialSeal } from "../src/license/seal.ts";

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean) => {
	if (cond) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
};

// 1. Deterministic: same inputs → same seal.
const ts1 = trialSeal(1000, "machineA");
const ts2 = trialSeal(1000, "machineA");
check("trialSeal is deterministic", ts1 === ts2);
const bs1 = bindSeal("lic1", "machineA");
const bs2 = bindSeal("lic1", "machineA");
check("bindSeal is deterministic", bs1 === bs2);

// 2. Any tampered field changes the seal (no reuse across values).
check("trialSeal changes with startedAt", trialSeal(1000, "m") !== trialSeal(1001, "m"));
check("trialSeal changes with machineId", trialSeal(1000, "m1") !== trialSeal(1000, "m2"));
check("bindSeal changes with licenseId", bindSeal("lic1", "m") !== bindSeal("lic2", "m"));
check("bindSeal changes with machineId", bindSeal("lic1", "m1") !== bindSeal("lic1", "m2"));

// 3. Domain separation: a trial seal and a bind seal over structurally similar
//    inputs must not collide (different keys).
check("trial and bind seals are domain-separated", trialSeal(1, "m") !== bindSeal("1", "m"));

// 4. Seals are non-empty base64url (no +/= padding chars).
{
	const s = trialSeal(42, "device-xyz");
	check("seal is non-empty", s.length > 0);
	check("seal is base64url (no +, /, =)", !/[+/=]/.test(s));
}

// 5. sealsEqual: true for identical, false for tampered, false for length
//    mismatch, and never throws on odd input.
{
	const s = bindSeal("licABC", "machineQ");
	check("sealsEqual true for identical seals", sealsEqual(s, s));
	check("sealsEqual false for a tampered seal", !sealsEqual(s, s.slice(0, -1) + (s.endsWith("A") ? "B" : "A")));
	check("sealsEqual false for different-length inputs", !sealsEqual("short", "muchlongervalue"));
	check("sealsEqual false for empty vs non-empty", !sealsEqual("", s));
	check("sealsEqual does not throw on empty/empty", sealsEqual("", "") === true || sealsEqual("", "") === false);
}

console.error(`\nsmoke-license-seal: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
