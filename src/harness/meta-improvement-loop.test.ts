// Loop-closure tests for the meta-improvement pipeline.
//
// The existing hardening tests call generateProposals twice with the SAME
// episode window, which passes even with counter-embedded dedup. These tests
// grow the window between calls (the way a real profile does) and assert the
// whole loop: no duplicate proposals, validate + accept, and the accepted rule
// reaching prompt injection.

import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EpisodeOutcome } from "../evolution/types.ts";
import { learnedGuidanceSection } from "./integration.ts";
import {
	acceptProposal,
	analyzePatterns,
	acceptedImprovementsForInjection,
	calibrateNoiseFloor,
	computeRsiVerificationTax,
	evaluatePromotion,
	formatMetaImprovementSummary,
	generateProposals,
	listAppliedProposals,
	recordEpisode,
	reviewProposals,
	validateProposal,
	type ImprovementProposal,
} from "./meta-improvement.ts";

const homes: string[] = [];

afterEach(() => {
	for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function home(): string {
	const value = mkdtempSync(join(tmpdir(), "svelka-meta-loop-"));
	homes.push(value);
	return value;
}

function metaRoot(h: string): string {
	return join(h, ".svelka", "meta-improvement");
}

function failedEpisode(id: string): EpisodeOutcome {
	return {
		version: 1,
		episodeId: id,
		sessionId: "session",
		repository: { cwdDigest: "repo", initialHead: "head", attestation: "git:head" },
		hashes: { model: "m", prompt: "p", toolSchema: "t" },
		toolTrace: [
			{
				sequence: 1,
				name: "Edit",
				inputHash: "i",
				resultHash: "r",
				isError: true,
				durationMs: 1,
			},
		],
		workspace: { beforeHash: "a", afterHash: "a" },
		mutations: [],
		checks: [],
		stopReason: "tool failed",
		durationMs: 1,
		tokens: { input: 1, output: 1 },
		costUsd: 0,
		outcome: "FAILED",
		startedAt: "2026-01-01T00:00:00.000Z",
		finishedAt: "2026-01-01T00:00:01.000Z",
	};
}

function recordMany(h: string, ids: readonly string[]): void {
	for (const id of ids) recordEpisode(failedEpisode(id), h);
}

test("provider setup errors and interrupted runs do not become workflow evidence", () => {
	const h = home();
	for (const id of ["provider-1", "provider-2", "provider-3"]) {
		recordEpisode(
			{
				...failedEpisode(id),
				toolTrace: [],
				tokens: { input: 0, output: 0 },
				stopReason: "no API key configured",
			},
			h,
		);
	}
	for (const id of ["interrupted-1", "interrupted-2", "interrupted-3"]) {
		recordEpisode(
			{
				...failedEpisode(id),
				outcome: "INCONCLUSIVE",
				stopReason: "run ended before terminal event",
			},
			h,
		);
	}

	expect(analyzePatterns(h).some((pattern) => pattern.key === "workflow:no-mutations")).toBe(false);

	// A failed attempt with model/tool activity still counts as incomplete work.
	recordMany(h, ["attempt-1", "attempt-2", "attempt-3"]);
	expect(analyzePatterns(h).some((pattern) => pattern.key === "workflow:no-mutations")).toBe(true);
});

function readProposals(h: string): ImprovementProposal[] {
	const path = join(metaRoot(h), "proposals.json");
	if (!existsSync(path)) return [];
	return JSON.parse(readFileSync(path, "utf8")) as ImprovementProposal[];
}

test("a growing evidence counter does not re-propose the same rule", () => {
	const h = home();
	recordMany(h, ["ep-1", "ep-2", "ep-3", "ep-4", "ep-5", "ep-6"]);
	const first = generateProposals(h);
	expect(first.length).toBeGreaterThan(0);

	// Three more episodes of the SAME failure: every counter in the pattern text
	// changes (6 -> 9 episodes, higher confidence). The old dedup compared the
	// counter-embedded pattern text and therefore proposed the rule again.
	recordMany(h, ["ep-7", "ep-8", "ep-9"]);
	expect(generateProposals(h)).toEqual([]);

	const stored = readProposals(h);
	expect(stored).toHaveLength(first.length);
	const identities = stored.map((p) => `${p.domain}:${p.improvement.content}`);
	expect(new Set(identities).size).toBe(stored.length);
});

test("reviewProposals validates and accepts, and the accepted rule reaches the prompt", () => {
	const h = home();
	recordMany(h, ["ep-a", "ep-b", "ep-c", "ep-d", "ep-e", "ep-f"]);
	const proposals = generateProposals(h);
	expect(proposals.length).toBeGreaterThan(0);
	expect(proposals.every((p) => !p.validated)).toBe(true);

	const first = reviewProposals(h);
	expect(first.accepted.length).toBeGreaterThan(0);
	expect(first.validated).toEqual(first.accepted);

	const applied = JSON.parse(
		readFileSync(join(metaRoot(h), "applied.json"), "utf8"),
	) as ImprovementProposal[];
	expect(applied.length).toBe(first.accepted.length);
	expect(applied.every((p) => p.validated && p.status === "accepted")).toBe(true);

	// Idempotent: nothing pending, nothing left to expire.
	expect(reviewProposals(h)).toEqual({ validated: [], accepted: [], expired: 0 });

	const injected = acceptedImprovementsForInjection(h);
	expect(injected.length).toBe(applied.length);
	const section = learnedGuidanceSection(h);
	expect(section).toContain("# Learned guidance");
	for (const rule of injected) expect(section).toContain(rule);
});

test("weak evidence is never validated or accepted", () => {
	const h = home();
	const weak: ImprovementProposal = {
		id: "proposal-weak",
		createdAt: "2026-01-01T00:00:00.000Z",
		domain: "workflow",
		status: "proposed",
		description: "weak",
		triggerPattern: "Recent episodes produced no mutations",
		evidenceEpisodeIds: ["only-one", "two"],
		confidence: 0.9,
		improvement: { type: "modify_workflow", target: "SVELKA.md", content: "Weak rule." },
		validated: false,
	};
	recordMany(h, ["ep-1", "ep-2", "ep-3", "ep-4", "ep-5", "ep-6"]);
	const stored = readProposals(h);
	stored.push(weak);
	const path = join(metaRoot(h), "proposals.json");
	require("node:fs").writeFileSync(path, JSON.stringify(stored, null, 2) + "\n", { mode: 0o600 });

	expect(validateProposal(weak.id, h)).toBe(false);
	const review = reviewProposals(h);
	expect(review.accepted).not.toContain(weak.id);
	expect(acceptedImprovementsForInjection(h)).not.toContain("Weak rule.");
});

test("duplicate proposals for one rule are expired, newest wins", () => {
	const h = home();
	recordMany(h, ["ep-1", "ep-2", "ep-3", "ep-4", "ep-5", "ep-6"]);
	const seed = generateProposals(h)[0];
	expect(seed).toBeDefined();
	const root = metaRoot(h);
	// Simulate the historical balloon: three copies of the same rule, written by
	// the counter-embedded dedup, each with its own counter-bearing pattern text.
	const copies: ImprovementProposal[] = [1, 2, 3].map((n) => ({
		...seed!,
		id: `proposal-copy-${n}`,
		createdAt: `2026-01-0${n}T00:00:00.000Z`,
		triggerPattern: `${n} recent episodes produced no mutations`,
		evidenceEpisodeIds: [`x-${n}`, `y-${n}`, `z-${n}`],
		confidence: 0.8,
		validated: false,
		status: "proposed",
	}));
	require("node:fs").writeFileSync(
		join(root, "proposals.json"),
		JSON.stringify(copies, null, 2) + "\n",
		{ mode: 0o600 },
	);

	const review = reviewProposals(h);
	expect(review.expired).toBe(2);
	expect(review.accepted).toEqual(["proposal-copy-3"]);

	const remaining = readProposals(h).filter((p) => p.status === "proposed");
	expect(remaining).toEqual([]);
	expect(acceptedImprovementsForInjection(h)).toHaveLength(1);
});

test("a late duplicate of an already-accepted rule is expired, never applied twice", () => {
	const h = home();
	recordMany(h, ["ep-1", "ep-2", "ep-3", "ep-4", "ep-5", "ep-6"]);
	const seed = generateProposals(h)[0];
	expect(seed).toBeDefined();

	const accepted = reviewProposals(h);
	expect(accepted.accepted).toContain(seed!.id);

	// A runtime still running the OLD generation path (the deployed binary, a peer
	// session) mints a fresh copy of the same rule afterwards: different id, higher
	// counter in the pattern text, strong evidence. This was observed live.
	const late: ImprovementProposal = {
		...seed!,
		id: "proposal-late-copy",
		createdAt: new Date(Date.parse(seed!.createdAt) + 86_400_000).toISOString(),
		triggerPattern: "9 episodes hit provider rate limits",
		evidenceEpisodeIds: ["p-1", "p-2", "p-3", "p-4"],
		confidence: 0.9,
		validated: false,
		status: "proposed",
	};
	const stored = readProposals(h);
	stored.push(late);
	require("node:fs").writeFileSync(
		join(metaRoot(h), "proposals.json"),
		JSON.stringify(stored, null, 2) + "\n",
		{ mode: 0o600 },
	);

	const review = reviewProposals(h);
	expect(review.accepted).toEqual([]);
	expect(review.expired).toBe(1);
	expect(readProposals(h).find((p) => p.id === late.id)?.status).toBe("expired");

	// The durable record stays one entry per rule.
	const applied = JSON.parse(readFileSync(join(metaRoot(h), "applied.json"), "utf8")) as
		ImprovementProposal[];
	const appliedIdentities = applied.map((p) => `${p.domain}:${p.improvement.content}`);
	expect(new Set(appliedIdentities).size).toBe(applied.length);
	expect(
		applied.filter(
			(p) => p.domain === seed!.domain && p.improvement.content === seed!.improvement.content,
		),
	).toHaveLength(1);
	expect(acceptedImprovementsForInjection(h)).toHaveLength(applied.length);
});

test("two accepted entries for one rule reconcile to the earliest", () => {
	const h = home();
	recordMany(h, ["ep-1", "ep-2", "ep-3", "ep-4", "ep-5", "ep-6"]);
	const seed = generateProposals(h)[0];
	expect(seed).toBeDefined();
	reviewProposals(h);

	// The state a live profile was actually in: one rule accepted twice under two
	// ids, both listed in applied.json.
	const first = readProposals(h).find((p) => p.status === "accepted")!;
	const sameRule = (p: ImprovementProposal): boolean =>
		p.domain === first.domain && p.improvement.content === first.improvement.content;
	const second: ImprovementProposal = {
		...first,
		id: "proposal-later-copy",
		createdAt: new Date(Date.parse(first.createdAt) + 86_400_000).toISOString(),
	};
	expect(second.createdAt > first.createdAt).toBe(true);
	const stored = readProposals(h);
	stored.push(second);
	require("node:fs").writeFileSync(
		join(metaRoot(h), "proposals.json"),
		JSON.stringify(stored, null, 2) + "\n",
		{ mode: 0o600 },
	);
	const appliedPath = join(metaRoot(h), "applied.json");
	const applied = JSON.parse(readFileSync(appliedPath, "utf8")) as ImprovementProposal[];
	applied.push(second);
	require("node:fs").writeFileSync(appliedPath, JSON.stringify(applied, null, 2) + "\n", {
		mode: 0o600,
	});

	const review = reviewProposals(h);
	expect(review.expired).toBe(1);
	expect(review.accepted).toEqual([]);

	const kept = readProposals(h).filter((p) => p.status === "accepted");
	expect(kept.filter(sameRule).map((p) => p.id)).toEqual([first.id]);
	expect(readProposals(h).find((p) => p.id === second.id)?.status).toBe("expired");

	const after = JSON.parse(readFileSync(appliedPath, "utf8")) as ImprovementProposal[];
	expect(after.filter(sameRule)).toHaveLength(1);
	const identities = after.map((p) => `${p.domain}:${p.improvement.content}`);
	expect(new Set(identities).size).toBe(after.length);
	expect(acceptedImprovementsForInjection(h)).toHaveLength(after.length);
});

test("CLS-RSI: evaluatePromotion and acceptProposal prevent unverified permanent promotion and reject regressions", () => {
	expect(
		evaluatePromotion({
			proposalHash: "",
			baselineHash: "base-1",
			fixed: 2,
			negativeFlips: 0,
			verificationTokens: 100,
		}),
	).toBe("needs_data");
	expect(
		evaluatePromotion({
			proposalHash: "prop-1",
			baselineHash: "base-1",
			fixed: 3,
			negativeFlips: 0,
			verificationTokens: 250,
		}),
	).toBe("scoped");
	expect(
		evaluatePromotion({
			proposalHash: "prop-1",
			baselineHash: "base-1",
			fixed: 3,
			negativeFlips: 0,
			heldOutDelta: -0.01,
			noiseFloor: 0.02,
			verificationTokens: 400,
		}),
	).toBe("promote");
	expect(
		evaluatePromotion({
			proposalHash: "prop-1",
			baselineHash: "base-1",
			fixed: 3,
			negativeFlips: 0,
			heldOutDelta: -0.05,
			noiseFloor: 0.02,
			verificationTokens: 400,
		}),
	).toBe("reject");
	expect(
		evaluatePromotion({
			proposalHash: "prop-1",
			baselineHash: "base-1",
			fixed: 1,
			negativeFlips: 2,
			verificationTokens: 150,
		}),
	).toBe("reject");

	// Without Sleep held-out evidence, reviewProposals only grants "scoped" (zero unverified permanent promotions)
	const h = home();
	for (let i = 1; i <= 3; i++) {
		recordEpisode(failedEpisode(`cls-a-${i}`), h);
		recordEpisode(
			{
				...failedEpisode(`cls-b-${i}`),
				toolTrace: [
					{
						sequence: 1,
						name: "Bash",
						inputHash: "ib",
						resultHash: "rb",
						isError: true,
						durationMs: 1,
					},
				],
			},
			h,
		);
	}
	const generated = generateProposals(h);
	expect(generated.length).toBeGreaterThanOrEqual(2);
	const wakeReview = reviewProposals(h);
	expect(wakeReview.accepted.length).toBe(generated.length);
	const appliedWake = listAppliedProposals(h);
	expect(appliedWake.every((p) => p.promotionTier === "scoped")).toBe(true);

	// Regressing candidate is rejected even after prior scoped acceptance
	const [first, second] = appliedWake;
	expect(first).toBeDefined();
	expect(second).toBeDefined();
	expect(
		acceptProposal(first!.id, h, {
			proposalHash: "prop-v1",
			baselineHash: "base-v1",
			fixed: 4,
			negativeFlips: 0,
			heldOutDelta: 0.05,
			noiseFloor: 0.01,
			verificationTokens: 600,
		}),
	).toBe(true);
	// Different proposal version hash cannot reuse first version's upgrade
	expect(
		acceptProposal(first!.id, h, {
			proposalHash: "prop-v2",
			baselineHash: "base-v1",
			fixed: 4,
			negativeFlips: 0,
			heldOutDelta: 0.05,
			verificationTokens: 50,
		}),
	).toBe(false);
	// Sleep regression rolls back second proposal
	expect(
		acceptProposal(second!.id, h, {
			proposalHash: "prop-second",
			baselineHash: "base-v1",
			fixed: 2,
			negativeFlips: 1,
			heldOutDelta: -0.1,
			noiseFloor: 0.01,
			verificationTokens: 320,
		}),
	).toBe(false);

	const finalApplied = listAppliedProposals(h);
	expect(finalApplied.find((p) => p.id === first!.id)?.promotionTier).toBe("permanent");
	expect(finalApplied.find((p) => p.id === first!.id)?.verificationTokens).toBe(600);
	expect(finalApplied.some((p) => p.id === second!.id)).toBe(false);

	const tax = computeRsiVerificationTax(h);
	expect(tax.totalVerificationTokens).toBe(920);
	expect(tax.permanentCount).toBe(1);
	expect(tax.rejectedCount).toBe(1);
	expect(tax.acceptedCount).toBe(finalApplied.length);
	expect(tax.tokensPerAccepted).toBe(Math.round(920 / finalApplied.length));
	expect(tax.episodeTotalTokens).toBeGreaterThan(0);
	expect(tax.verificationShare).toBeGreaterThan(0);
	expect(formatMetaImprovementSummary(h)).toContain("verification tokens: 920");

	expect(calibrateNoiseFloor([failedEpisode("a"), failedEpisode("b")])).toBeUndefined();
	const calibrated = calibrateNoiseFloor([
		{ ...failedEpisode("c1"), outcome: "VERIFIED", checks: [{ name: "t", status: "passed", required: true, durationMs: 1 }] },
		{ ...failedEpisode("c2"), checks: [{ name: "t", status: "failed", required: true, durationMs: 1 }] },
		{ ...failedEpisode("c3"), outcome: "VERIFIED", checks: [{ name: "t", status: "passed", required: true, durationMs: 1 }] },
		{ ...failedEpisode("c4"), checks: [{ name: "t", status: "failed", required: true, durationMs: 1 }] },
	]);
	expect(calibrated).toBeDefined();
	expect(calibrated!).toBeGreaterThanOrEqual(0.01);
	expect(calibrated!).toBeLessThanOrEqual(0.25);
});
