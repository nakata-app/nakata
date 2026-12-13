import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureLicenseBinding } from "./binding.ts";

test("bare SVELKA_ALLOW_REBIND cannot move a license to another machine", () => {
	const home = mkdtempSync(join(tmpdir(), "svelka-bind-hardening-"));
	try {
		const first = ensureLicenseBinding("lic-1", 1_700_000_000, home, {
			SVELKA_DEV: "1",
			SVELKA_TEST_MACHINE_ID: "machine-a",
		});
		expect(first.ok).toBe(true);

		const bypassAttempt = ensureLicenseBinding("lic-1", 1_700_000_100, home, {
			SVELKA_ALLOW_REBIND: "1",
			// No SVELKA_DEV: release binaries must ignore the rebind escape hatch.
			SVELKA_TEST_MACHINE_ID: "machine-b",
		});
		expect(bypassAttempt).toEqual({
			ok: false,
			reason: "device_mismatch",
		});
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("explicit dev-mode rebind remains available for support/tests", () => {
	const home = mkdtempSync(join(tmpdir(), "svelka-bind-dev-"));
	try {
		expect(
			ensureLicenseBinding("lic-1", 1_700_000_000, home, {
				SVELKA_DEV: "1",
				SVELKA_TEST_MACHINE_ID: "machine-a",
			}).ok,
		).toBe(true);
		const rebound = ensureLicenseBinding("lic-1", 1_700_000_100, home, {
			SVELKA_DEV: "1",
			SVELKA_ALLOW_REBIND: "1",
			SVELKA_TEST_MACHINE_ID: "machine-b",
		});
		expect(rebound.ok).toBe(true);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});
