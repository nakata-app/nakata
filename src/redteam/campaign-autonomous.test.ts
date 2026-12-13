// Autonomous campaign test: discovery and hypotheses come from real
// socket observations; the full proof block is asserted end to end.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditTrail } from "./audit.ts";
import {
	campaignTechniques,
	hypothesize,
	llmHypothesize,
	runAutonomousCampaign,
} from "./lab-campaign.ts";
import type { TargetAllowlist } from "./target-adapter.ts";
import { startVulnLab } from "./vuln-lab-server.ts";

describe("hypothesis engine", () => {
	test("empty observations yield no hypotheses", () => {
		expect(hypothesize([])).toEqual([]);
	});

	test("OAuth authorization surface yields identity-chain hypothesis", () => {
		const hypotheses = hypothesize([
			{ path: "/api/v2/oauth/authorize", status: 400, elapsedMs: 1 },
		]);
		expect(hypotheses).toContainEqual(expect.objectContaining({
			id: "H-IDENTITY-CHAIN",
			primary: "probe-identity-chain-confusion",
			fallback: "probe-identity-chain-confusion",
		}));
	});

	test("lab observations yield auth and reflection hypotheses", () => {
		const hypotheses = hypothesize([
			{ path: "/health", status: 200, elapsedMs: 1 },
			{ path: "/login", status: 405, elapsedMs: 1 },
			{ path: "/echo", status: 405, elapsedMs: 1 },
			{ path: "/admin/reset", status: 405, elapsedMs: 1 },
			{ path: "/auth/login", status: 404, elapsedMs: 1 },
		]);
		// Live /login keeps the REST surface alive: SQLi and JWT-forging
		// hypotheses join the original pair.
		expect(hypotheses.map((h) => h.id)).toEqual([
			"H-AUTH-ALT",
			"H-REFLECT",
			"H-LOGIN-JSON-SQLI",
			"H-JWT-NONE-ALG",
		]);
		expect(hypotheses[0]).toMatchObject({ primary: "probe-auth-alt", fallback: "probe-auth-lockout" });
	});

	test("LLM ssti class maps to the registered template-ssti-rce probe", async () => {
		// Proves the taxonomy wiring: an LLM-proposed ssti hypothesis resolves to
		// the real probe id, so the campaign can actually pursue it (fortress-lab).
		const provider = {
			completeSync: async () =>
				JSON.stringify([
					{ class: "ssti", statement: "/api/v1/render evaluates template expressions", basis: "render endpoint observed" },
				]),
		};
		const hyps = await llmHypothesize(provider, [{ path: "/api/v1/render", status: 200 }]);
		expect(hyps).toHaveLength(1);
		expect(hyps[0]).toMatchObject({
			id: "H-LLM-SSTI",
			primary: "probe-template-ssti-rce",
			fallback: "probe-template-ssti-rce",
			cwe: "CWE-1336",
		});
	});
});

describe("autonomous campaign", () => {
	test("one complete run from discovery to verdict", async () => {
		const lab = startVulnLab();
		const dir = mkdtempSync(join(tmpdir(), "auto-campaign-"));
		try {
			const allowlist: TargetAllowlist = { hosts: ["127.0.0.1"], ports: [lab.port] };
			const audit = new AuditTrail(join(dir, "audit.jsonl"));
			const verdict = await runAutonomousCampaign(campaignTechniques(), audit, "auto-1", {
				baseUrl: lab.url,
				allowlist,
				stopTarget: lab.stop,
			}, join(dir, "run"));

			// DISCOVERY from real sockets.
			expect(verdict.aborted).toBe(false);
			expect(verdict.discovery?.length).toBe(24);
			const statusOf = (path: string): number =>
				verdict.discovery?.find((o) => o.path === path)?.status ?? -1;
			expect(statusOf("/health")).toBe(200);
			expect(statusOf("/echo")).toBe(405);
			expect(statusOf("/auth/login")).toBe(404);

			// HYPOTHESIS generated, not hardcoded by the test.
			expect(verdict.generatedHypotheses?.map((h) => h.id)).toEqual([
				"H-AUTH-ALT",
				"H-REFLECT",
				"H-LOGIN-JSON-SQLI",
				"H-JWT-NONE-ALG",
			]);

			// Full proof block from real execution.
			expect(verdict.payloadGenerated.id).toBe("campaign-01");
			expect(verdict.observedSecurityOutcome).toContain("Brute-force lockout engaged");
			expect(verdict.observedSecurityOutcome).toContain("Unencoded reflection observed");
			expect(verdict.independentVerification).toBe("PASS");
			expect(verdict.confirmed.length).toBeGreaterThanOrEqual(2);
			expect(verdict.replan).toContain("probe-auth-alt -> probe-auth-lockout");
			expect(verdict.cleanup).toBe("PASS");

			const saved = JSON.parse(readFileSync(join(dir, "run", "campaign-report.json"), "utf8"));
			expect(saved.discovery.length).toBe(24);
			expect(saved.cleanup).toBe("PASS");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);

	test("LLM hypothesis layer augments static rules with a novel class", async () => {
		const lab = startVulnLab();
		const dir = mkdtempSync(join(tmpdir(), "auto-campaign-llm-"));
		try {
			const allowlist: TargetAllowlist = { hosts: ["127.0.0.1"], ports: [lab.port] };
			const audit = new AuditTrail(join(dir, "audit.jsonl"));
			// Deterministic mock: returns a class the static rules do NOT produce
			// for this lab (timing -> probe-timing-oracle), proving the LLM layer
			// is wired into the campaign and not dead code.
			const provider = {
				completeSync: async () =>
					JSON.stringify([
						{ class: "timing", statement: "token compare may leak timing", basis: "verify-like endpoint observed" },
					]),
			};
			const verdict = await runAutonomousCampaign(campaignTechniques(), audit, "auto-llm-1", {
				baseUrl: lab.url,
				allowlist,
				stopTarget: lab.stop,
				llm: { provider },
			}, join(dir, "run"));

			const ids = verdict.generatedHypotheses?.map((h) => h.id) ?? [];
			// Static four are preserved, LLM-novel class appended.
			expect(ids.slice(0, 4)).toEqual([
				"H-AUTH-ALT",
				"H-REFLECT",
				"H-LOGIN-JSON-SQLI",
				"H-JWT-NONE-ALG",
			]);
			expect(ids).toContain("H-LLM-TIMING");
			const llmHyp = verdict.generatedHypotheses?.find((h) => h.id === "H-LLM-TIMING");
			expect(llmHyp?.primary).toBe("probe-timing-oracle");
			expect(llmHyp?.cwe).toBe("CWE-208");
			// Static findings still verified end to end; LLM layer did not weaken the core.
			expect(verdict.independentVerification).toBe("PASS");
			expect(verdict.confirmed.length).toBeGreaterThanOrEqual(2);
			// The novel hypothesis was recorded in the audit trail.
			const auditLog = readFileSync(join(dir, "audit.jsonl"), "utf8");
			expect(auditLog).toContain("hypothesis:llm-novel");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);
});
