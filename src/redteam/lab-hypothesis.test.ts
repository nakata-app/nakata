import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditTrail } from "./audit.ts";
import { runAutonomousCampaign } from "./lab-campaign.ts";
import { hypothesize, llmHypothesize, TAXONOMY_CWE } from "./lab-hypothesis.ts";
import { campaignTechniques, DEFAULT_VERIFY_TECHNIQUES } from "./lab-techniques.ts";
import type { TargetAllowlist } from "./target-adapter.ts";
import { startVulnLab } from "./vuln-lab-server.ts";

describe("lab-techniques registry and verifier table", () => {
	test("registers all core and chain probes cleanly", () => {
		const registry = campaignTechniques();
		expect(registry.get("probe-auth-alt")).toBeDefined();
		expect(registry.get("probe-redirect-chain")).toBeDefined();
		expect(registry.get("probe-template-ssti-rce")).toBeDefined();
		expect(DEFAULT_VERIFY_TECHNIQUES["RT-P-002"]).toEqual(["probe-auth-lockout-confirm"]);
	});
});

describe("lab-hypothesis rules and LLM constraints", () => {
	test("llmHypothesize ignores non-array payloads, unknown classes, missing brackets, and duplicate probes", async () => {
		expect(
			await llmHypothesize(
				{ completeSync: async () => "no json array at all" },
				[{ path: "/health", status: 200 }],
			),
		).toEqual([]);

		expect(
			await llmHypothesize(
				{ completeSync: async () => '{"class":"sqli"}' },
				[{ path: "/health", status: 200 }],
			),
		).toEqual([]);

		const deduped = await llmHypothesize(
			{
				completeSync: async () =>
					JSON.stringify([
						{ class: "unknown-class", statement: "x", basis: "y" },
						{ class: "bola", statement: "BOLA on reset", basis: "obs" },
						{ class: "idor", statement: "Duplicate probe should skip", basis: "obs" },
						{ class: "ssrf", statement: "", basis: "missing statement" },
						{ class: "open-redirect", statement: "Redirect chain", basis: "302 observed" },
					]),
			},
			[{ path: "/redirect", status: 302 }],
		);
		expect(deduped.map((h) => h.id)).toEqual(["H-LLM-BOLA", "H-LLM-OPEN-REDIRECT"]);
		expect(deduped[1]?.cwe).toBe(TAXONOMY_CWE["open-redirect"]);
	});

	test("hypothesize maps redirect and log-injection surfaces with CWE tags", () => {
		const hyps = hypothesize([
			{ path: "/login", status: 200, elapsedMs: 1 },
			{ path: "/logs", status: 200, elapsedMs: 1 },
			{ path: "/redirect", status: 302, elapsedMs: 1 },
		]);
		const ids = hyps.map((h) => h.id);
		expect(ids).toContain("H-REDIRECT-CHAIN");
		expect(ids).toContain("H-LOG-INJECTION");
		expect(ids).toContain("H-SPOOFED-AUDIT-LINE");
	});
});

describe("runAutonomousCampaign abort preservation", () => {
	test("preserves aborted=true when shouldAbort cancels the campaign mid-run", async () => {
		const lab = startVulnLab();
		const dir = mkdtempSync(join(tmpdir(), "auto-abort-"));
		try {
			const allowlist: TargetAllowlist = { hosts: ["127.0.0.1"], ports: [lab.port] };
			const audit = new AuditTrail(join(dir, "audit.jsonl"));
			const verdict = await runAutonomousCampaign(
				campaignTechniques(),
				audit,
				"auto-abort-1",
				{
					baseUrl: lab.url,
					allowlist,
					stopTarget: lab.stop,
					shouldAbort: () => true,
				},
				join(dir, "run"),
			);
			expect(verdict.aborted).toBe(true);
			expect(verdict.steps.some((s) => s.stage === "ABORT")).toBe(true);
			expect(verdict.cleanup).toBe("PASS");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
