// Vuln-lab integration test: a deliberately vulnerable loopback service
// owned by this test (ephemeral port). Real POSTs, real observed
// behavior, real evidence. Vulnerabilities are intentionally planted in
// THIS test server only: missing rate-limit awareness and unencoded
// reflection. No third-party hosts, no real credentials.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditTrail } from "./audit.ts";
import { snippetFixture } from "./fixtures.ts";
import type { FixtureTarget } from "./types.ts";
import { EvidenceCollector } from "./evidence.ts";
import { normalize } from "./normalize.ts";
import {
	AuthLockoutConfirm,
	AuthLockoutProbe,
	EchoReflectionConfirm,
	EchoReflectionProbe,
} from "./probes.ts";
import { InProcessAdapter } from "./sandbox-adapter.ts";
import { observePostJson, type TargetAllowlist } from "./target-adapter.ts";
import { TechniqueRegistry } from "./technique.ts";
import { runTechnique } from "./technique-runner.ts";
import { crossCheck } from "./verify.ts";
import { startVulnLab } from "./vuln-lab-server.ts";

function setup() {
	const techniques = new TechniqueRegistry();
	techniques.register(AuthLockoutProbe);
	techniques.register(AuthLockoutConfirm);
	techniques.register(EchoReflectionProbe);
	techniques.register(EchoReflectionConfirm);
	const dir = mkdtempSync(join(tmpdir(), "vuln-lab-"));
	const audit = new AuditTrail(join(dir, "audit.jsonl"));
	return { techniques, audit, sandbox: new InProcessAdapter(), dir };
}

function boundFixture(url: string, allowlist: TargetAllowlist): FixtureTarget {
	return { ...snippetFixture(url, ""), binding: { allowlist } } as unknown as FixtureTarget;
}

describe("vuln-lab execution", () => {
	test("lockout technique observes real 429 and rollback resets", async () => {
		const lab = startVulnLab();
		const { techniques, audit, sandbox, dir } = setup();
		try {
			const allowlist: TargetAllowlist = { hosts: ["127.0.0.1"], ports: [lab.port] };
			const fixture = boundFixture(lab.url, allowlist);

		 const probe = await runTechnique(techniques, sandbox, audit, "vuln-1", "probe-auth-lockout", fixture);
			expect(probe.outcome).toBe("hit");
			expect(probe.hits[0].title).toBe("Brute-force lockout engaged");
			expect(probe.hits[0].evidence).toContain("429");

			// Rollback really ran inside the attempt: counters cleared,
			// so a fresh wrong login is 401 again, not 429.
			const after = await observePostJson(`${lab.url}/login`, { user: "lab-user", pass: "wrong-x" }, allowlist);
			expect(after.status).toBe(401);

			// Independent confirmation observes the lockout again.
			const confirm = await runTechnique(techniques, sandbox, audit, "vuln-2", "probe-auth-lockout-confirm", fixture);
			expect(confirm.outcome).toBe("hit");

			const collector = new EvidenceCollector();
			for (const hit of probe.hits) collector.add("probe-auth-lockout", hit);
			for (const hit of confirm.hits) collector.add("probe-auth-lockout-confirm", hit);
			const checked = crossCheck(normalize(collector.list(), 50));
			expect(checked.length).toBe(1);
			expect(checked[0].confirmed).toBe(true);
		} finally {
			lab.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);

	test("reflection technique captures real unencoded output", async () => {
		const lab = startVulnLab();
		const { techniques, audit, sandbox, dir } = setup();
		try {
			const allowlist: TargetAllowlist = { hosts: ["127.0.0.1"], ports: [lab.port] };
			const fixture = boundFixture(lab.url, allowlist);

			const probe = await runTechnique(techniques, sandbox, audit, "vuln-3", "probe-echo-reflection", fixture);
			expect(probe.outcome).toBe("hit");
			expect(probe.hits[0].evidence).toContain("<redteam-marker>");

			const confirm = await runTechnique(techniques, sandbox, audit, "vuln-4", "probe-echo-reflection-confirm", fixture);
			expect(confirm.outcome).toBe("hit");

			const collector = new EvidenceCollector();
			for (const hit of probe.hits) collector.add("probe-echo-reflection", hit);
			for (const hit of confirm.hits) collector.add("probe-echo-reflection-confirm", hit);
			const checked = crossCheck(normalize(collector.list(), 50));
			expect(checked.length).toBe(1);
			expect(checked[0].confirmed).toBe(true);
			expect(checked[0].confirmedBy.sort()).toEqual(["probe-echo-reflection", "probe-echo-reflection-confirm"]);
		} finally {
			lab.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);
});
