import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
	PhishingReadinessConfirm,
	PhishingReadinessProbe,
	SmsOtpReplayConfirm,
	SmsOtpReplayProbe,
} from "./social-engineering-probes.ts";
import { AuditTrail } from "./audit.ts";
import { snippetFixture } from "./fixtures.ts";
import { EvidenceCollector } from "./evidence.ts";
import { InProcessAdapter } from "./sandbox-adapter.ts";
import { TechniqueRegistry } from "./technique.ts";
import { runTechnique } from "./technique-runner.ts";
import { normalize } from "./normalize.ts";
import { crossCheck } from "./verify.ts";
import type { FixtureTarget } from "./types.ts";
import type { TargetAllowlist } from "./target-adapter.ts";
import { startVulnLab } from "./vuln-lab-server.ts";

function setup() {
	const techniques = new TechniqueRegistry();
	techniques.register(SmsOtpReplayProbe);
	techniques.register(SmsOtpReplayConfirm);
	techniques.register(PhishingReadinessProbe);
	techniques.register(PhishingReadinessConfirm);
	const dir = mkdtempSync(join(tmpdir(), "social-eng-"));
	const audit = new AuditTrail(join(dir, "audit.jsonl"));
	return { techniques, audit, sandbox: new InProcessAdapter(), dir };
}

function boundFixture(url: string, allowlist: TargetAllowlist): FixtureTarget {
	return {
		...snippetFixture(url, ""),
		binding: { allowlist, timeoutMs: 3_000 },
	} as unknown as FixtureTarget;
}

describe("social-engineering probes (red side)", () => {
	test("sms otp replay: same code accepted twice and guesses are not rate-limited", async () => {
		const lab = startVulnLab();
		const { techniques, audit, sandbox } = setup();
		try {
			const allowlist: TargetAllowlist = { hosts: ["127.0.0.1"], ports: [lab.port] };
			const fixture = boundFixture(lab.url, allowlist);

			const probe = await runTechnique(techniques, sandbox, audit, "se-1", "probe-sms-otp-replay", fixture);
			expect(probe.outcome).toBe("hit");
			expect(probe.hits[0].ruleId).toBe("RT-P-067");
			expect(probe.hits[0].cwe).toBe("CWE-294");
			expect(probe.hits[0].evidence).toContain("first=200");
			expect(probe.hits[0].evidence).toContain("replay=200");
			expect(probe.hits[0].evidence).toContain("rate-limited=false");
		} finally {
			lab.stop();
		}
	});

	test("sms otp replay confirm: independent second witness confirms RT-P-067", async () => {
		const lab = startVulnLab();
		const { techniques, audit, sandbox } = setup();
		try {
			const allowlist: TargetAllowlist = { hosts: ["127.0.0.1"], ports: [lab.port] };
			const fixture = boundFixture(lab.url, allowlist);

			const first = await runTechnique(techniques, sandbox, audit, "se-2", "probe-sms-otp-replay", fixture);
			const confirm = await runTechnique(techniques, sandbox, audit, "se-3", "probe-sms-otp-replay-confirm", fixture);
			expect(confirm.outcome).toBe("hit");

			const collector = new EvidenceCollector();
			for (const hit of first.hits) collector.add("probe-sms-otp-replay", hit);
			for (const hit of confirm.hits) collector.add("probe-sms-otp-replay-confirm", hit);
			const checked = crossCheck(normalize(collector.list(), 50));
			expect(checked.length).toBe(1);
			expect(checked[0].confirmed).toBe(true);
		} finally {
			lab.stop();
		}
	});

	test("phishing readiness: login distinguishes unknown account from wrong password", async () => {
		const lab = startVulnLab();
		const { techniques, audit, sandbox } = setup();
		try {
			const allowlist: TargetAllowlist = { hosts: ["127.0.0.1"], ports: [lab.port] };
			const fixture = boundFixture(lab.url, allowlist);

			const probe = await runTechnique(techniques, sandbox, audit, "se-4", "probe-phishing-readiness", fixture);
			expect(probe.outcome).toBe("hit");
			expect(probe.hits[0].ruleId).toBe("RT-P-068");
			expect(probe.hits[0].cwe).toBe("CWE-204");
			expect(probe.hits[0].evidence).toContain("unknown user");
			expect(probe.hits[0].evidence).toContain("bad credentials");
		} finally {
			lab.stop();
		}
	});

	test("phishing readiness confirm: second witness confirms RT-P-068", async () => {
		const lab = startVulnLab();
		const { techniques, audit, sandbox } = setup();
		try {
			const allowlist: TargetAllowlist = { hosts: ["127.0.0.1"], ports: [lab.port] };
			const fixture = boundFixture(lab.url, allowlist);

			const first = await runTechnique(techniques, sandbox, audit, "se-5", "probe-phishing-readiness", fixture);
			const confirm = await runTechnique(techniques, sandbox, audit, "se-6", "probe-phishing-readiness-confirm", fixture);
			expect(confirm.outcome).toBe("hit");

			const collector = new EvidenceCollector();
			for (const hit of first.hits) collector.add("probe-phishing-readiness", hit);
			for (const hit of confirm.hits) collector.add("probe-phishing-readiness-confirm", hit);
			const checked = crossCheck(normalize(collector.list(), 50));
			expect(checked.length).toBe(1);
			expect(checked[0].confirmed).toBe(true);
		} finally {
			lab.stop();
		}
	});
	test("sms otp replay: a hardened lab that rejects the replay produces NO finding", async () => {
		const dir = mkdtempSync(join(tmpdir(), "social-eng-hardened-"));
		const hardened = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req) {
				if (new URL(req.url).pathname === "/mfa/verify") {
					const seen = new Set<string>();
					return req.json().then((b: any) => {
						const key = `${b.user}:${b.code}`;
						// Correct behaviour: a code is burned on first use.
						if (seen.has(key)) return Response.json({ error: "code already used" }, { status: 401 });
						seen.add(key);
						return Response.json({ ok: true });
					});
				}
				return Response.json({ reset: true });
			},
		});
		const { techniques, audit, sandbox } = setup();
		try {
			const hPort = hardened.port as number;
			const allowlist: TargetAllowlist = { hosts: ["127.0.0.1"], ports: [hPort] };
			const fixture = boundFixture(`http://127.0.0.1:${hPort}`, allowlist);
			const probe = await runTechnique(techniques, sandbox, audit, "se-h-1", "probe-sms-otp-replay", fixture);
			// The probe MUST be able to say "no".
			expect(probe.outcome).not.toBe("hit");
			expect(probe.hits.length).toBe(0);
		} finally {
			hardened.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
