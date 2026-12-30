// Integration smoke test: proves the self-improving pipeline runs end-to-end
// (self-repair + failure-memory + meta-improvement) on a failed episode, is
// LLM-free and deterministic, and writes only under SVELKA_RUNTIME_HOME so a
// test never touches the real ~/.svelka profile.

import { describe, expect, test, afterAll } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EpisodeOutcome, ToolTraceEntry, VerificationCheck } from "../evolution/types.ts";
import { runSelfImprovingPipeline } from "./integration.ts";
import { appendEpisodeOutcome } from "../evolution/store.ts";

const originalHome = process.env.SVELKA_RUNTIME_HOME;
const testHome = mkdtempSync(join(tmpdir(), "svelka-harness-int-"));
process.env.SVELKA_RUNTIME_HOME = testHome;

afterAll(() => {
	if (originalHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
	else process.env.SVELKA_RUNTIME_HOME = originalHome;
	rmSync(testHome, { recursive: true, force: true });
});

function tool(name: string, isError: boolean): ToolTraceEntry {
	return { sequence: 1, name, inputHash: "in", resultHash: "out", isError, durationMs: 10 };
}

function check(name: string, status: VerificationCheck["status"]): VerificationCheck {
	return { name, status, required: true, durationMs: 10 };
}

function baseEpisode(overrides: Partial<EpisodeOutcome>): EpisodeOutcome {
	return {
		version: 1,
		episodeId: "ep-int",
		sessionId: "sess-int",
		repository: { cwdDigest: "d", initialHead: null, attestation: "a" },
		hashes: { model: "m", prompt: "p", toolSchema: "t" },
		toolTrace: [tool("bash", true)],
		workspace: { beforeHash: "a", afterHash: "b" },
		mutations: [],
		checks: [check("verify", "failed")],
		stopReason: "429 rate limit",
		durationMs: 100,
		tokens: { input: 10, output: 4 },
		costUsd: 0.001,
		outcome: "FAILED",
		startedAt: new Date(0).toISOString(),
		finishedAt: new Date(1000).toISOString(),
		...overrides,
	};
}

function failedEpisode(): EpisodeOutcome {
	return baseEpisode({});
}

describe("runSelfImprovingPipeline", () => {
	test("reserved holdout episodes cannot seed proposals through any mining input", () => {
		const home = mkdtempSync(join(tmpdir(), "svelka-holdout-"));
		try {
			const episode = baseEpisode({episodeId:"training"});
			const heldout = baseEpisode({episodeId:"reserved"});
			appendEpisodeOutcome({episode:heldout, home});
			const result = runSelfImprovingPipeline({episode, otherEpisodes:[heldout], holdoutEpisodes:[heldout], home});
			expect(result.evolutionClusters).toEqual([]);
			expect(result.evolutionSuggestions).toEqual([]);
			const control = runSelfImprovingPipeline({episode, otherEpisodes:[baseEpisode({episodeId:"training-2"})], holdoutEpisodes:[heldout], home});
			expect(control.evolutionClusters.length).toBeGreaterThan(0);
			expect(control.evolutionClusters.every(cluster => !cluster.episodeIds.includes("reserved"))).toBe(true);
		} finally { rmSync(home, {recursive:true,force:true}); }
	});
	test("runs on a FAILED episode and produces a non-empty report", () => {
		// An isolated home matters: the failure memory is idempotent per
		// episodeId, so reusing the operator's real store silently returns a
		// null record once "ep-int" has been recorded on this machine.
		const home = mkdtempSync(join(tmpdir(), "svelka-int-report-"));
		try {
			const result = runSelfImprovingPipeline({ episode: failedEpisode(), home });
			expect(result.episodeId).toBe("ep-int");
			// A failed episode must be picked up by self-repair + failure memory.
			expect(result.selfRepair).not.toBeNull();
			expect(result.selfRepair!.attempted).toBe(true);
			expect(result.failureRecord).not.toBeNull();
			// Report must be non-empty and mention the failure class.
			expect(result.report.length).toBeGreaterThan(0);
			expect(result.report).toContain("Self-Repair");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("skips self-repair for a VERIFIED episode (no failure signals)", () => {
		const verified = baseEpisode({
			outcome: "VERIFIED",
			stopReason: "",
			toolTrace: [tool("bash", false)],
			checks: [check("verify", "passed")],
		});
		const result = runSelfImprovingPipeline({ episode: verified });
		expect(result.selfRepair).toBeNull();
		expect(result.failureRecord).toBeNull();
	});

	test("is deterministic and does not throw", () => {
		expect(() => runSelfImprovingPipeline({ episode: failedEpisode() })).not.toThrow();
		const a = runSelfImprovingPipeline({ episode: failedEpisode() });
		const b = runSelfImprovingPipeline({ episode: failedEpisode() });
		expect(a.selfRepair?.diagnosis.failureClass).toBe(b.selfRepair?.diagnosis.failureClass);
	});

	test("a healthy episode still reconciles the store and applies nothing twice", () => {
		const isolated = mkdtempSync(join(tmpdir(), "svelka-harness-reconcile-"));
		try {
			const metaRoot = join(isolated, ".svelka", "meta-improvement");
			mkdirSync(metaRoot, { recursive: true });
			// The state a live profile reached: one rule accepted twice under two ids,
			// both listed in applied.json, written while the old generation path ran.
			const first = {
				id: "p-accepted-1",
				domain: "workflow",
				improvement: { content: "Break a no-mutation turn into smaller sub-tasks." },
				triggerPattern: "3 recent episodes produced no mutations",
				evidenceEpisodeIds: ["e-1", "e-2", "e-3"],
				confidence: 0.8,
				createdAt: "2026-01-01T00:00:00.000Z",
				validated: true,
				status: "accepted",
			};
			const second = { ...first, id: "p-accepted-2", createdAt: "2026-01-02T00:00:00.000Z" };
			writeFileSync(join(metaRoot, "proposals.json"), JSON.stringify([first, second], null, 2), {
				mode: 0o600,
			});
			writeFileSync(join(metaRoot, "applied.json"), JSON.stringify([first, second], null, 2), {
				mode: 0o600,
			});

			const verified = baseEpisode({
				episodeId: "ep-healthy",
				outcome: "VERIFIED",
				stopReason: "",
				toolTrace: [tool("bash", false)],
				checks: [check("verify", "passed")],
			});
			const result = runSelfImprovingPipeline({ episode: verified, home: isolated });

			// Self-repair is still skipped for a healthy episode...
			expect(result.selfRepair).toBeNull();
			// ...but the loop now closes anyway, so a pending copy of an applied rule
			// is expired instead of being applied a second time.
			expect(result.proposalReview?.expired).toBe(1);
			const proposals = JSON.parse(readFileSync(join(metaRoot, "proposals.json"), "utf8")) as
				Array<{ id: string; status: string }>;
			expect(proposals.find((p) => p.id === "p-accepted-2")?.status).toBe("expired");
			const applied = JSON.parse(readFileSync(join(metaRoot, "applied.json"), "utf8")) as
				Array<{ id: string }>;
			expect(applied.map((p) => p.id)).toEqual(["p-accepted-1"]);
		} finally {
			rmSync(isolated, { recursive: true, force: true });
		}
	});

	test("explicit home isolates every self-improvement store from runtimeHome", () => {
		const isolated = mkdtempSync(join(tmpdir(), "svelka-harness-explicit-"));
		try {
			const unique = baseEpisode({ episodeId: "ep-explicit-home" });
			runSelfImprovingPipeline({ episode: unique, home: isolated });

			const isolatedEpisodes = join(isolated, ".svelka", "meta-improvement", "episodes.jsonl");
			const isolatedFailures = join(isolated, ".svelka", "failure-memory", "failures.jsonl");
			expect(existsSync(isolatedEpisodes)).toBe(true);
			expect(existsSync(isolatedFailures)).toBe(true);
			expect(readFileSync(isolatedEpisodes, "utf8")).toContain("ep-explicit-home");
			expect(readFileSync(isolatedFailures, "utf8")).toContain("ep-explicit-home");

			const ambientEpisodes = join(testHome, ".svelka", "meta-improvement", "episodes.jsonl");
			const ambientFailures = join(testHome, ".svelka", "failure-memory", "failures.jsonl");
			if (existsSync(ambientEpisodes)) {
				expect(readFileSync(ambientEpisodes, "utf8")).not.toContain("ep-explicit-home");
			}
			if (existsSync(ambientFailures)) {
				expect(readFileSync(ambientFailures, "utf8")).not.toContain("ep-explicit-home");
			}
		} finally {
			rmSync(isolated, { recursive: true, force: true });
		}
	});

	test("failing holdout persistently rejects proposals even with promotionEvidence and Sleep promotes clean runs", () => {
		const isolated = mkdtempSync(join(tmpdir(), "svelka-cls-rsi-int-"));
		const promotedHome = mkdtempSync(join(tmpdir(), "svelka-cls-rsi-prom-"));
		try {
			const lesson = {
				name: "int-lesson",
				kind: "do" as const,
				description: "Run bun test before finishing",
				body: "Verify bun test passes",
				createdAt: "2026-01-01T00:00:00.000Z",
				lastUsedAt: "2026-01-01T00:00:00.000Z",
				useCount: 3,
				successCount: 3,
				failureCount: 0,
				recentUses: [{ success: true, at: "2026-01-01T00:00:00.000Z" }],
				provenance: { episodeId: "src", outcome: "VERIFIED" as const, checks: ["unit"], failedTools: [] },
				tags: ["tool:Edit", "check:unit"],
				verified: true,
				injectionCount: 1,
				lastInjectedAt: null,
			};
			// Seed 2 failures so the 3rd triggers proposal generation
			runSelfImprovingPipeline({ episode: baseEpisode({ episodeId: "f-1" }), home: isolated });
			runSelfImprovingPipeline({ episode: baseEpisode({ episodeId: "f-2" }), home: isolated });
			// 3rd failure with a FAILING holdout episode must reject persistently even if positive promotionEvidence is passed
			const blocked = runSelfImprovingPipeline({
				episode: baseEpisode({ episodeId: "f-3" }),
				lessons: [lesson],
				holdoutEpisodes: [baseEpisode({ episodeId: "holdout-bad" })],
				promotionEvidence: {
					proposalHash: "prop-int-bypass-attempt",
					baselineHash: "base-int-1",
					fixed: 5,
					negativeFlips: 0,
					heldOutDelta: 0.2,
					noiseFloor: 0.01,
					verificationTokens: 111,
				},
				home: isolated,
			});
			expect(blocked.regressionGate?.verdict).toBe("REJECT");
			expect(blocked.newProposals.length).toBeGreaterThan(0);
			expect(blocked.proposalReview?.accepted).toEqual([]);

			// Subsequent normal turn must NOT accept the holdout-rejected proposal
			const followUpNormal = runSelfImprovingPipeline({
				episode: baseEpisode({
					episodeId: "ok-after-holdout-fail",
					outcome: "VERIFIED",
					toolTrace: [tool("Edit", false)],
					checks: [check("unit", "passed")],
					stopReason: "stop",
				}),
				lessons: [lesson],
				home: isolated,
			});
			expect(followUpNormal.proposalReview?.accepted).toEqual([]);

			// Clean run: Wake generates & scopes proposal, then passing holdout + Sleep PromotionEvidence promotes to permanent
			runSelfImprovingPipeline({ episode: baseEpisode({ episodeId: "p-1" }), home: promotedHome });
			runSelfImprovingPipeline({ episode: baseEpisode({ episodeId: "p-2" }), home: promotedHome });
			runSelfImprovingPipeline({ episode: baseEpisode({ episodeId: "p-3" }), home: promotedHome });

			const promoted = runSelfImprovingPipeline({
				episode: baseEpisode({
					episodeId: "ok-4",
					outcome: "VERIFIED",
					toolTrace: [tool("Edit", false)],
					checks: [check("unit", "passed")],
					stopReason: "stop",
				}),
				lessons: [lesson],
				holdoutEpisodes: [baseEpisode({
					episodeId: "holdout-good",
					outcome: "VERIFIED",
					checks: [check("unit", "passed")],
				})],
				promotionEvidence: {
					proposalHash: "prop-int-1",
					baselineHash: "base-int-1",
					fixed: 2,
					negativeFlips: 0,
					heldOutDelta: 0.03,
					noiseFloor: 0.01,
					verificationTokens: 777,
				},
				home: promotedHome,
			});
			expect(promoted.regressionGate?.verdict).toBe("ACCEPT");
			expect(promoted.proposalReview?.accepted.length).toBeGreaterThan(0);
			expect(promoted.report).toContain("tier=permanent");
			expect(promoted.report).toContain("verificationTokens=777");

			// Seed checked outcomes and confirm omitted noiseFloor calibrates automatically without crashing
			const calibrated = runSelfImprovingPipeline({
				episode: baseEpisode({
					episodeId: "ok-5",
					outcome: "VERIFIED",
					toolTrace: [tool("Edit", false)],
					checks: [check("unit", "passed")],
					stopReason: "stop",
				}),
				otherEpisodes: [
					baseEpisode({ episodeId: "cal-1", outcome: "VERIFIED", checks: [check("unit", "passed")] }),
					baseEpisode({ episodeId: "cal-2", outcome: "FAILED", checks: [check("unit", "failed")] }),
				],
				holdoutEpisodes: [baseEpisode({
					episodeId: "holdout-good-2",
					outcome: "VERIFIED",
					checks: [check("unit", "passed")],
				})],
				promotionEvidence: {
					proposalHash: "prop-int-2",
					baselineHash: "base-int-2",
					fixed: 2,
					negativeFlips: 0,
					heldOutDelta: -0.02,
					verificationTokens: 120,
				},
				home: promotedHome,
			});
			expect(calibrated.report).toContain("verification tokens:");
		} finally {
			rmSync(isolated, { recursive: true, force: true });
			rmSync(promotedHome, { recursive: true, force: true });
		}
	});
});
