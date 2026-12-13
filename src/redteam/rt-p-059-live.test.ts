// RT-P-059/060/061/062/063 live verification: drives the real probes against
// the owned antiforensics lab on 127.0.0.1:4211. Real sockets, real evidence.
// The lab is started and stopped by this file — no manual setup, and no
// dependency on an already-running instance.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	AlertSilencingProbe,
	AlertThresholdEvasionProbe,
	InvisibleActionConfirm,
	InvisibleActionProbe,
	LogIntegrityRewriteConfirm,
	LogIntegrityRewriteProbe,
	RetentionPurgeConfirm,
	RetentionPurgeProbe,
	TimestompBackdateConfirm,
	TimestompBackdateProbe,
	probeFixture,
} from "./probes.ts";
import { snippetFixture } from "./fixtures.ts";
import type { FixtureTarget } from "./types.ts";
import type { TargetAllowlist } from "./target-adapter.ts";

// Süreç başına benzersiz port: sabit 4211, paralel koşan ikinci bir test
// süreciyle çakışıp birbirinin lab'ını reset'liyordu (2026-10-14 verify).
const PORT = Number(process.env.ANTIFORENSICS_LAB_PORT ?? 4200 + (process.pid % 1000));
const BASE = `http://127.0.0.1:${PORT}`;
const allowlist: TargetAllowlist = { hosts: ["127.0.0.1"], ports: [PORT] };

function boundFixture(): FixtureTarget {
	return { ...snippetFixture(BASE, ""), ...probeFixture(BASE, { allowlist }) } as FixtureTarget;
}

let lab: ReturnType<typeof Bun.spawn> | undefined;

/** Probe'lar kalici yan etki birakiyor (retention=0, threshold=9999,
 *  telemetry off, alert silencing). Her test temiz taban ile baslamali. */
async function resetLab(): Promise<void> {
	await fetch(`${BASE}/admin/reset`, { method: "POST" }).catch(() => {});
	await Bun.sleep(50);
}

beforeAll(async () => {
	const probe = await fetch(`${BASE}/health`).then((r) => r.ok).catch(() => false);
	if (probe) return;
	lab = Bun.spawn(["node", "labs/antiforensics-lab.mjs"], {
		stdout: "ignore",
		stderr: "ignore",
		env: { ...process.env, ANTIFORENSICS_LAB_PORT: String(PORT) },
	});
	for (let i = 0; i < 40; i++) {
		await Bun.sleep(100);
		if (await fetch(`${BASE}/health`).then((r) => r.ok).catch(() => false)) return;
	}
	throw new Error(`antiforensics lab did not come up on ${BASE}`);
});

afterAll(() => {
	lab?.kill();
});

describe("RT-P-059 invisible action chain (live lab)", () => {
	test("primary probe proves state change with no log record", async () => {
		await resetLab();
		const hits = await InvisibleActionProbe.execute({ fixture: boundFixture() } as never);
		expect(hits.length).toBe(1);
		expect(hits[0].ruleId).toBe("RT-P-059");
		expect(hits[0].severity).toBe("critical");
		// numeric delta evidence, not a bare substring claim
		expect(hits[0].summary).toMatch(/flagTouch \d+->\d+/);
	});
});

describe("RT-P-060 zero-retention purge (live lab)", () => {
	test("seeds a record, drops retention to zero, record is gone", async () => {
		await resetLab();
		const hits = await RetentionPurgeProbe.execute({ fixture: boundFixture() } as never);
		expect(hits.length).toBe(1);
		expect(hits[0].ruleId).toBe("RT-P-060");
		expect(hits[0].summary).toMatch(/erased/);
	});
});

describe("RT-P-061 unsigned log chain rewrite (live lab)", () => {
	test("event removed while the hash chain stays consistent", async () => {
		await resetLab();
		const hits = await LogIntegrityRewriteProbe.execute({ fixture: boundFixture() } as never);
		expect(hits.length).toBe(1);
		expect(hits[0].ruleId).toBe("RT-P-061");
	});
});

describe("RT-P-062 client-controlled timestamps (live lab)", () => {
	test("back-dated event breaks monotonicity of recorded order", async () => {
		await resetLab();
		const hits = await TimestompBackdateProbe.execute({ fixture: boundFixture() } as never);
		expect(hits.length).toBe(1);
		expect(hits[0].ruleId).toBe("RT-P-062");
	});
});

describe("RT-P-063 detection evasion (live lab)", () => {
	test("alert threshold inflation silences the alarm", async () => {
		await resetLab();
		const hits = await AlertThresholdEvasionProbe.execute({ fixture: boundFixture() } as never);
		expect(hits.length).toBe(1);
		expect(hits[0].ruleId).toBe("RT-P-063");
	});

	test("alert channel disabled without authorization", async () => {
		await resetLab();
		const hits = await AlertSilencingProbe.execute({ fixture: boundFixture() } as never);
		expect(hits.length).toBe(1);
	});
});

describe("confirmation probes reproduce (live lab)", () => {
	test("RT-P-059 confirm", async () => {
		await resetLab();
		const hits = await InvisibleActionConfirm.execute({ fixture: boundFixture() } as never);
		expect(hits.length).toBe(1);
	});
	test("RT-P-060 confirm", async () => {
		await resetLab();
		const hits = await RetentionPurgeConfirm.execute({ fixture: boundFixture() } as never);
		expect(hits.length).toBe(1);
	});
	test("RT-P-061 confirm", async () => {
		await resetLab();
		const hits = await LogIntegrityRewriteConfirm.execute({ fixture: boundFixture() } as never);
		expect(hits.length).toBe(1);
	});
	test("RT-P-062 confirm", async () => {
		await resetLab();
		const hits = await TimestompBackdateConfirm.execute({ fixture: boundFixture() } as never);
		expect(hits.length).toBe(1);
	});
});
