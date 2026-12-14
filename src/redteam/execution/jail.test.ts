// Execution jail acceptance tests: real child processes, real loopback
// sockets, real timeouts. The only synthetic pieces are the owned lab
// servers (ephemeral ports) and dummy credential values.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditTrail } from "../audit.ts";
import { EvidenceCollector } from "../evidence.ts";
import { normalize } from "../normalize.ts";
import { snippetFixture } from "../fixtures.ts";
import type { FixtureTarget } from "../types.ts";
import {
	AuthLockoutConfirm,
	AuthLockoutProbe,
	AuthLoginAltProbe,
	HttpHealthProbe,
} from "../probes.ts";
import { TechniqueRegistry } from "../technique.ts";
import { campaignTechniques, runAutonomousCampaign } from "../lab-campaign.ts";
import { startVulnLab } from "../vuln-lab-server.ts";
import { crossCheck } from "../verify.ts";
import { resultPath, readResult } from "./evidence-channel.ts";
import { createJailExecutor, ExecutionJail } from "./execution-jail.ts";
import { auditWorkDir, capText, raceTimeout } from "./resource-limits.ts";
import type { TargetAllowlist } from "../target-adapter.ts";

function setup() {
	const dir = mkdtempSync(join(tmpdir(), "jail-"));
	const audit = new AuditTrail(join(dir, "audit.jsonl"));
	const techniques = new TechniqueRegistry();
	techniques.register(HttpHealthProbe);
	techniques.register(AuthLockoutProbe);
	techniques.register(AuthLockoutConfirm);
	techniques.register(AuthLoginAltProbe);
	return { audit, techniques, dir };
}

function boundFixture(url: string, allowlist: TargetAllowlist): FixtureTarget {
	return { ...snippetFixture(url, ""), binding: { allowlist } } as unknown as FixtureTarget;
}

describe("jail lifecycle", () => {
	test("1. creation allocates, destruction removes", () => {
		const { audit, dir } = setup();
		try {
			const jail = ExecutionJail.create({ allowlist: { hosts: ["127.0.0.1"], ports: [80] } }, audit, "t1");
			expect(existsSync(jail.ctx.workDir)).toBe(true);
			jail.destroy();
			expect(existsSync(jail.ctx.workDir)).toBe(false);
			expect(jail.destroy().filesRemoved).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("policy rejects empty allowlist, remote hosts, bad timeout", () => {
		const { audit, dir } = setup();
		try {
			expect(() => ExecutionJail.create({ allowlist: { hosts: [], ports: [] } }, audit)).toThrow("allowlist");
			expect(() => ExecutionJail.create({ allowlist: { hosts: ["93.184.216.0"], ports: [80] } }, audit)).toThrow(
				"non-loopback",
			);
			expect(() =>
				ExecutionJail.create({ allowlist: { hosts: ["127.0.0.1"], ports: [80] }, timeoutMs: 10 }, audit),
			).toThrow("timeoutMs");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("7. kill switch refuses creation and execution", async () => {
		const { audit, dir } = setup();
		try {
			process.env.REDTEAM_KILL_SWITCH = "1";
			try {
				expect(() =>
					ExecutionJail.create({ allowlist: { hosts: ["127.0.0.1"], ports: [80] } }, audit),
				).toThrow("kill switch");
			} finally {
				delete process.env.REDTEAM_KILL_SWITCH;
			}
			const jail = ExecutionJail.create({ allowlist: { hosts: ["127.0.0.1"], ports: [80] } }, audit, "t7");
			try {
				process.env.REDTEAM_KILL_SWITCH = "1";
				try {
					const result = await jail.execute("probe-http-health", {
						kind: "snippet",
						ref: "http://127.0.0.1/",
						content: "",
						binding: undefined,
					});
					expect(result.status).toBe("denied");
				} finally {
					delete process.env.REDTEAM_KILL_SWITCH;
				}
			} finally {
				jail.destroy();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("10. reset wipes state and the jail stays usable", async () => {
		const lab = startVulnLab();
		const { audit, dir } = setup();
		const jail = ExecutionJail.create(
			{ allowlist: { hosts: ["127.0.0.1"], ports: [lab.port] } },
			audit,
			"t10",
		);
		try {
			const fixture = boundFixture(lab.url, { hosts: ["127.0.0.1"], ports: [lab.port] });
			const first = await jail.execute("probe-http-health", {
				kind: fixture.kind,
				ref: fixture.ref,
				content: fixture.content,
				binding: (fixture as unknown as { binding: unknown }).binding,
			});
			expect(first.status).toBe("ok");
			writeFileSync(join(jail.ctx.workDir, "junk.tmp"), "x");
			const reset = jail.reset();
			expect(reset.filesRemoved).toBeGreaterThanOrEqual(1);
			const second = await jail.execute("probe-http-health", {
				kind: fixture.kind,
				ref: fixture.ref,
				content: fixture.content,
				binding: (fixture as unknown as { binding: unknown }).binding,
			});
			expect(second.status).toBe("ok");
		} finally {
			jail.destroy();
			lab.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("jailed execution", () => {
	test("2-5. real process, target interaction, evidence, not mocked", async () => {
		const lab = startVulnLab();
		const { audit, dir } = setup();
		const jail = ExecutionJail.create(
			{ allowlist: { hosts: ["127.0.0.1"], ports: [lab.port] } },
			audit,
			"t2",
		);
		try {
			const fixture = boundFixture(lab.url, { hosts: ["127.0.0.1"], ports: [lab.port] });
			const result = await jail.execute("probe-http-health", {
				kind: fixture.kind,
				ref: fixture.ref,
				content: fixture.content,
				binding: (fixture as unknown as { binding: unknown }).binding,
			});
			expect(result.status).toBe("ok");
			expect(result.exitCode).toBe(0);
			const observed = jail.observe();
			expect(observed.channelBytes).toBeGreaterThan(0);
			const hits = jail.collectEvidence();
			expect(hits.length).toBe(1);
			expect(hits[0].summary).toContain("200");
			expect(hits[0].evidence).toContain("vuln-lab-ok");
		} finally {
			jail.destroy();
			lab.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("timeout kills the child and is reported", async () => {
		const hanging = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => new Promise<Response>(() => {}),
		});
		const port = hanging.port;
		if (port === undefined) throw new Error("hang server did not bind");
		const { audit, dir } = setup();
		const jail = ExecutionJail.create(
			{ allowlist: { hosts: ["127.0.0.1"], ports: [port] }, timeoutMs: 500 },
			audit,
			"t-timeout",
		);
		try {
			const result = await jail.execute("probe-http-health", {
				kind: "snippet",
				ref: `http://127.0.0.1:${port}`,
				content: "",
				binding: { allowlist: { hosts: ["127.0.0.1"], ports: [port] } },
			});
			expect(result.status).toBe("timeout");
			expect(result.timedOut).toBe(true);
			expect(result.elapsedMs).toBeLessThan(10_000);
		} finally {
			jail.destroy();
			hanging.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);

	test("6. resource limits enforced on the channel and workdir", () => {
		expect(capText("abcdef", 4).truncated).toBe(true);
		expect(capText("abc", 4).truncated).toBe(false);
		const { audit, dir } = setup();
		const jail = ExecutionJail.create({ allowlist: { hosts: ["127.0.0.1"], ports: [80] } }, audit, "t6");
		try {
			writeFileSync(resultPath(jail.ctx.workDir), "x".repeat(2048));
			expect(readResult(jail.ctx.workDir, 1024).ok).toBe(false);
			writeFileSync(join(jail.ctx.workDir, "a"), "a");
			writeFileSync(join(jail.ctx.workDir, "b"), "b");
			writeFileSync(join(jail.ctx.workDir, "c"), "c");
			expect(auditWorkDir(jail.ctx.workDir, 2).overLimit).toBe(true);
		} finally {
			jail.destroy();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("raceTimeout resolves both ways", async () => {
		expect(await raceTimeout(Promise.resolve(1), 100)).toEqual({ done: true, value: 1 });
		expect(await raceTimeout(new Promise(() => {}), 20)).toEqual({ done: false });
	});

	test("8-9. failed execution still cleans up on destroy", async () => {
		const { audit, dir } = setup();
		const jail = ExecutionJail.create({ allowlist: { hosts: ["127.0.0.1"], ports: [80] } }, audit, "t8");
		const workDir = jail.ctx.workDir;
		try {
			const result = await jail.execute("no-such-technique", {
				kind: "snippet",
				ref: "x",
				content: "",
				binding: undefined,
			});
			expect(result.status).toBe("ok");
			expect(() => jail.collectEvidence()).toThrow();
		} finally {
			jail.destroy();
			expect(existsSync(workDir)).toBe(false);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("11-12. jailed verifier confirms, jailed replan recovers", async () => {
		const lab = startVulnLab();
		const { audit, dir } = setup();
		try {
			const allowlist = { hosts: ["127.0.0.1"], ports: [lab.port] };
			const fixture = boundFixture(lab.url, allowlist);
			const run = async (runId: string, techniqueId: string) => {
				const jail = ExecutionJail.create({ allowlist }, audit, runId);
				try {
					const spec = {
						kind: fixture.kind,
						ref: fixture.ref,
						content: fixture.content,
						binding: (fixture as unknown as { binding: unknown }).binding,
					};
					const result = await jail.execute(techniqueId, spec);
					if (result.status !== "ok") throw new Error(`jailed run ${result.status}`);
					return jail.collectEvidence();
				} finally {
					jail.destroy();
				}
			};
			// Alt path 404s for real: no-hit, then replan to lockout for real.
			const altHits = await run("r-alt", "probe-auth-alt");
			expect(altHits).toEqual([]);
			const lockHits = await run("r-lock", "probe-auth-lockout");
			expect(lockHits.length).toBe(1);
			const confirmHits = await run("r-confirm", "probe-auth-lockout-confirm");
			const collector = new EvidenceCollector();
			for (const hit of lockHits) collector.add("probe-auth-lockout", hit);
			for (const hit of confirmHits) collector.add("probe-auth-lockout-confirm", hit);
			const checked = crossCheck(normalize(collector.list(), 50));
			expect(checked.length).toBe(1);
			expect(checked[0].confirmed).toBe(true);
		} finally {
			lab.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);
});

describe("campaign through jail", () => {
	test("13. complete autonomous campaign with jailed execution", async () => {
		const lab = startVulnLab();
		const dir = mkdtempSync(join(tmpdir(), "jail-campaign-"));
		try {
			const allowlist: TargetAllowlist = { hosts: ["127.0.0.1"], ports: [lab.port] };
			const audit = new AuditTrail(join(dir, "audit.jsonl"));
			const verdict = await runAutonomousCampaign(campaignTechniques(), audit, "jail-camp-1", {
				baseUrl: lab.url,
				allowlist,
				stopTarget: lab.stop,
				techniqueRun: createJailExecutor({ allowlist, timeoutMs: 8_000 }, audit),
			}, join(dir, "run"));
			expect(verdict.aborted).toBe(false);
			expect(verdict.independentVerification).toBe("PASS");
			expect(verdict.confirmed.length).toBeGreaterThanOrEqual(2);
			expect(verdict.cleanup).toBe("PASS");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 120_000);
});
