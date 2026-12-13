#!/usr/bin/env bun
// Unit smoke for ensureLicenseBinding (license↔device binding, was untested).
// The security invariants: a license first-binds to the current device; the
// same device re-validates ok; a DIFFERENT device with the same license is
// refused (shared-token defense); a tampered bind seal is refused; a new
// license id replaces the bind; and SVELKA_ALLOW_REBIND forces a rebind
// (support / migration). machineFingerprint is pinned via SVELKA_TEST_MACHINE_ID
// + SVELKA_DEV=1 so two "devices" can be simulated hermetically.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindPath, ensureLicenseBinding } from "../src/license/binding.ts";

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean) => {
	if (cond) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
};

// env that pins the device fingerprint to `id`.
const dev = (id: string): NodeJS.ProcessEnv => ({ SVELKA_DEV: "1", SVELKA_TEST_MACHINE_ID: id });

function withHome<T>(fn: (home: string) => T): T {
	const home = mkdtempSync(join(tmpdir(), "svelka-bind-"));
	try { return fn(home); }
	finally { rmSync(home, { recursive: true, force: true }); }
}

// 1. First activation binds; same device re-validates ok.
withHome((home) => {
	const first = ensureLicenseBinding("licA", 1000, home, dev("machine-1"));
	check("first activation binds ok", first.ok && (first as { bound: boolean }).bound === true);
	const second = ensureLicenseBinding("licA", 2000, home, dev("machine-1"));
	check("same device re-validates ok", second.ok);
});

// 2. Same license, DIFFERENT device → device_mismatch (shared-token defense).
withHome((home) => {
	ensureLicenseBinding("licA", 1000, home, dev("machine-1"));
	const other = ensureLicenseBinding("licA", 2000, home, dev("machine-2"));
	check("different device is refused (device_mismatch)", !other.ok && (other as { reason: string }).reason === "device_mismatch");
});

// 3. A NEW license id on the same device replaces the bind (upgrade/repurchase).
withHome((home) => {
	ensureLicenseBinding("licA", 1000, home, dev("machine-1"));
	const upgraded = ensureLicenseBinding("licB", 2000, home, dev("machine-1"));
	check("a new license id rebinds ok", upgraded.ok);
});

// 4. A tampered bind seal is refused.
withHome((home) => {
	ensureLicenseBinding("licA", 1000, home, dev("machine-1"));
	const path = bindPath(home);
	const rec = JSON.parse(readFileSync(path, "utf8"));
	rec.seal = "tampered-seal-value";
	writeFileSync(path, JSON.stringify(rec));
	const checked = ensureLicenseBinding("licA", 3000, home, dev("machine-1"));
	check("tampered bind seal is refused (seal_bad)", !checked.ok && (checked as { reason: string }).reason === "seal_bad");
});

// 5. SVELKA_ALLOW_REBIND forces a rebind even from a different device.
withHome((home) => {
	ensureLicenseBinding("licA", 1000, home, dev("machine-1"));
	const forced = ensureLicenseBinding("licA", 2000, home, { ...dev("machine-2"), SVELKA_ALLOW_REBIND: "1" });
	check("SVELKA_ALLOW_REBIND forces rebind on a new device", forced.ok);
	// After a forced rebind, machine-2 is now the bound device.
	const revalidate = ensureLicenseBinding("licA", 3000, home, dev("machine-2"));
	check("forced rebind makes the new device the bound one", revalidate.ok);
});

console.error(`\nsmoke-license-binding: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
