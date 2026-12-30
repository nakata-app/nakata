// Self-Improving Harness — Integration Layer.
//
// Ties together:
//   - self-repair.ts     (diagnose → fix → re-verify)
//   - regression-guard.ts (holdout + fresh-context)
//   - failure-memory.ts   (failure patterns → guardrails)
//   - meta-improvement.ts (episode patterns → prompt/tool/workflow optimization)
//
// Single entry point for the evolution observer hook. Called after every
// episode to trigger the self-improving pipeline.
//
// Flow:
//   Episode completes
//     ├── if FAILED/BLOCKED → self-repair loop
//     │     ├── diagnoseFailure → generateRepairInstruction
//     │     ├── recordFailure → detectPatterns → generateGuardrails
//     │     └── generateProposals (meta-improvement)
//     ├── if VERIFIED → closeLessonLoop (existing)
//     ├── regressionGate (for accepted improvements)
//     └── format report for telemetry

import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { EpisodeOutcome } from "../evolution/types.ts";
import { observeEvolution } from "../evolution/controller.ts";
import { readRecentEpisodeOutcomes } from "../evolution/store.ts";
import type { FailureCluster, EvolutionRecord } from "../evolution/self-improvement.ts";
import type { AgentLessonRecord } from "./auto-lesson.ts";
import { darwinRulesForInjection } from "./darwin-rules.ts";
import { attemptSelfRepair, formatSelfRepairResult, type SelfRepairResult } from "./self-repair.ts";
import { regressionGate, formatRegressionGateResult, type RegressionGateResult } from "./regression-guard.ts";
import {
  recordFailure,
  generateGuardrails,
  activeGuardrailsForInjection,
  formatFailureMemorySummary,
  type FailureRecord,
  type Guardrail,
} from "./failure-memory.ts";
import {
  calibrateNoiseFloor,
  recordEpisode,
  generateProposals,
  rejectProposalsOnHoldout,
  reviewProposals,
  listAppliedProposals,
  acceptedImprovementsForInjection,
  formatMetaImprovementSummary,
  type ImprovementProposal,
  type PromotionEvidence,
} from "./meta-improvement.ts";
import {
  computeBaselineHash,
  enqueueSleepEvaluation,
  recordBaselineMeasurement,
  runSleepPromotionCycle,
  type PairedEvaluationCase,
  type SleepPromotionOutcome,
} from "./promotion-runner.ts";

// ── Types ────────────────────────────────────────────────────────────────────

export interface SelfImprovingResult {
  /** The episode that was processed. */
  episodeId: string;
  /** Self-repair result (null if episode was VERIFIED). */
  selfRepair: SelfRepairResult | null;
  /** Failure record (null if episode was VERIFIED). */
  failureRecord: FailureRecord | null;
  /** New guardrails generated. */
  newGuardrails: Guardrail[];
  /** New meta-improvement proposals. */
  newProposals: ImprovementProposal[];
  /** Outcome of closing the proposal loop (validate + accept + dedupe). */
  proposalReview: { validated: string[]; accepted: string[]; expired: number } | null;
  /** Optional Sleep evaluation cycle outcomes from this pipeline run. */
  sleepPromotions?: SleepPromotionOutcome[];
  /** Regression gate result (null if no improvement to validate). */
  regressionGate: RegressionGateResult | null;
  /** Repeated, evidence-backed failure/opportunity clusters. */
  evolutionClusters: FailureCluster[];
  /** Prior interventions relevant to the current episode. */
  evolutionMemory: EvolutionRecord[];
  /** Minimal interventions suggested from repeated evidence. */
  evolutionSuggestions: Array<{ hypothesisId: string; proposalId: string; level: string; description: string }>;
  /** Human-readable report. */
  report: string;
}

// ── Integration ──────────────────────────────────────────────────────────────

/**
 * Main entry point: run the self-improving pipeline after an episode.
 *
 * This is designed to be called from the evolution observer hook,
 * AFTER the episode outcome is determined and AFTER autoHarnessEpisode.
 *
 * Deterministic, LLM-free, never throws.
 */
export function runSelfImprovingPipeline(options: {
  episode: EpisodeOutcome;
  /** Lessons available for regression guard evaluation. */
  lessons?: AgentLessonRecord[];
  /** Other episodes for fresh-context critic. */
  otherEpisodes?: EpisodeOutcome[];
  /** Holdout episodes for regression guard. */
  holdoutEpisodes?: EpisodeOutcome[];
  /** Explicit CLS-RSI paired / held-out promotion evidence for pending proposals. */
  promotionEvidence?: PromotionEvidence | Record<string, PromotionEvidence>;
  /** Explicit learning/runtime home. Keeps profiles/tests/concurrent runtimes isolated. */
  home?: string;
  /** Repository eligible for bounded autonomous experiments. */
  cwd?: string;
  /** Optional Sleep evaluation runner to execute paired held-out candidate trials. */
  sleepEvaluation?: {
    baselineHash?: string;
    baselineCases: readonly PairedEvaluationCase[];
    evaluateCandidate: Parameters<typeof runSleepPromotionCycle>[0]["evaluateCandidate"];
  };
}): SelfImprovingResult {
  const { episode, lessons = [], otherEpisodes = [], holdoutEpisodes = [] } = options;
  const home = options.home;

  // 1. Record episode in meta-improvement sliding window
  recordEpisode(episode, home);

  // 2. Initialize result
  const result: SelfImprovingResult = {
    episodeId: episode.episodeId,
    selfRepair: null,
    failureRecord: null,
    newGuardrails: [],
    newProposals: [],
    proposalReview: null,
    regressionGate: null,
    evolutionClusters: [],
    evolutionMemory: [],
    evolutionSuggestions: [],
    report: "",
  };

  // 3. If episode failed, run self-repair + failure memory
  if (episode.outcome === "FAILED" || episode.outcome === "BLOCKED") {
    // Self-repair diagnosis
    result.selfRepair = attemptSelfRepair(episode);

    // Record failure in failure memory
    result.failureRecord = recordFailure({ episode, ...(home !== undefined ? { home } : {}) }) ?? null;

    // Detect patterns once inside the guardrail generator, under the same home.
    result.newGuardrails = generateGuardrails(home);

    // Generate meta-improvement proposals in the same isolated runtime home.
    const scopeCwdDigest =
      episode.repository?.cwdDigest ??
      (options.cwd ? createHash("sha256").update(resolve(options.cwd)).digest("hex") : undefined);
    result.newProposals = generateProposals(
      home,
      scopeCwdDigest ? { cwdDigest: scopeCwdDigest } : undefined,
    );
  }

  // 4. Evaluate regression guard BEFORE closing proposal acceptance so a failing
  // holdout suite blocks uncalibrated auto-promotion into applied.json.
  if (lessons.length > 0 || result.newProposals.length > 0) {
    const holdout = holdoutEpisodes.length > 0 ? holdoutEpisodes : [];
    const others = otherEpisodes.length > 0 ? otherEpisodes : [];

    // Evaluate every lesson oldest-to-newest. An earlier rejection cannot be
    // hidden by a more recent acceptable lesson in the same batch.
    for (const lesson of lessons) {
      const gate = regressionGate({
        lesson,
        holdoutEpisodes: holdout,
        otherEpisodes: others,
      });
      if (result.regressionGate?.verdict !== "REJECT") {
        result.regressionGate = gate;
      }
    }
  }

  // Close the proposal loop on every episode when holdout checks did not fail:
  // without explicit Sleep held-out evidence, accepted proposals remain strictly "scoped".
  // Failing holdouts persistently reject pending/scoped candidates and can NEVER be bypassed
  // by passing promotionEvidence in the same run or on a subsequent turn.
  const holdoutFailed = result.regressionGate?.holdout?.verdict === "FAIL";
  const baselineHash = computeBaselineHash({
    episodes: otherEpisodes.length > 0 ? otherEpisodes : [episode],
  });
  const checkedHoldouts = holdoutEpisodes.filter((ep) => ep.checks.length > 0 && ep.outcome !== "INCONCLUSIVE");
  if (checkedHoldouts.length > 0) {
    const passRate =
      checkedHoldouts.filter((ep) => ep.outcome === "VERIFIED").length / checkedHoldouts.length;
    const holdoutTokens = checkedHoldouts.reduce(
      (sum, ep) => sum + (ep.tokens?.input ?? 0) + (ep.tokens?.output ?? 0),
      0,
    );
    recordBaselineMeasurement(home, baselineHash, [passRate], holdoutTokens);
  }
  const empiricalNoiseFloor = calibrateNoiseFloor([episode, ...holdoutEpisodes, ...otherEpisodes]);
  const withNoiseFloor = (ev: PromotionEvidence): PromotionEvidence =>
    ev.noiseFloor === undefined && empiricalNoiseFloor !== undefined
      ? { ...ev, noiseFloor: empiricalNoiseFloor }
      : ev;
  const promotionOptions = options.promotionEvidence
    ? "proposalHash" in options.promotionEvidence
      ? { defaultPromotion: withNoiseFloor(options.promotionEvidence as PromotionEvidence) }
      : {
          promotionByProposalId: Object.fromEntries(
            Object.entries(options.promotionEvidence as Record<string, PromotionEvidence>).map(
              ([id, ev]) => [id, withNoiseFloor(ev)],
            ),
          ),
        }
    : undefined;
  if (holdoutFailed) {
    rejectProposalsOnHoldout(home, { reason: "holdout_regression" });
    result.proposalReview = { validated: [], accepted: [], expired: 0 };
  } else {
    result.proposalReview = reviewProposals(home, promotionOptions);
    for (const entry of listAppliedProposals(home)) {
      if (entry.promotionTier === "scoped") {
        enqueueSleepEvaluation(home, entry.id, baselineHash);
      }
    }
    if (options.sleepEvaluation) {
      const sleepOutcomes = runSleepPromotionCycle({
        home,
        baselineHash: options.sleepEvaluation.baselineHash ?? baselineHash,
        baselineCases: options.sleepEvaluation.baselineCases,
        evaluateCandidate: options.sleepEvaluation.evaluateCandidate,
      });
      result.sleepPromotions = sleepOutcomes;
      for (const item of sleepOutcomes) {
        if (item.accepted && !result.proposalReview.accepted.includes(item.proposalId)) {
          result.proposalReview.accepted.push(item.proposalId);
        }
      }
    }
  }

  // 5. Mine repeated failure/opportunity mechanisms while keeping reserved
  // holdouts out of every mining input. This is observational only; the bounded
  // scheduler above remains the sole foreground-to-lab bridge.
  try {
    const durableEpisodes = readRecentEpisodeOutcomes(
      home === undefined ? { limit: 50 } : { home, limit: 50 },
    );
    const byId = new Map(durableEpisodes.map((item) => [item.episodeId, item]));
    byId.set(episode.episodeId, episode);
    for (const item of otherEpisodes) byId.set(item.episodeId, item);
    for (const item of holdoutEpisodes) byId.delete(item.episodeId);
    const observation = observeEvolution([...byId.values()], episode.stopReason, home);
    result.evolutionClusters = observation.clusters;
    result.evolutionMemory = observation.relevantHistory;
    result.evolutionSuggestions = observation.suggestions.map(({ hypothesis, proposal }) => ({
      hypothesisId: hypothesis.id,
      proposalId: proposal.id,
      level: proposal.level,
      description: proposal.description,
    }));
  } catch {
    // Advisory evolution memory must never block task completion.
  }

  // 6. Format report
  const reportParts: string[] = [];

  if (result.selfRepair) {
    reportParts.push(formatSelfRepairResult(result.selfRepair));
  }

  if (result.regressionGate) {
    reportParts.push(formatRegressionGateResult(result.regressionGate));
  }

  if (result.newGuardrails.length > 0) {
    reportParts.push(
      `## New Guardrails\n\n${result.newGuardrails.map((g) => `- ${g.category}: ${g.text.split("\n")[0]}`).join("\n")}`,
    );
  }

  if (result.newProposals.length > 0) {
    reportParts.push(
      `## New Proposals\n\n${result.newProposals.map((p) => `- [${p.domain}] ${p.description} (confidence: ${p.confidence.toFixed(2)})`).join("\n")}`,
    );
  }

  if (result.proposalReview && result.proposalReview.accepted.length > 0) {
    const appliedById = new Map(listAppliedProposals(home).map((p) => [p.id, p]));
    const details = result.proposalReview.accepted
      .map((id) => {
        const entry = appliedById.get(id);
        const tier = entry?.promotionTier ?? "scoped";
        const tokens = entry?.verificationTokens;
        return tokens !== undefined
          ? `- ${id}: tier=${tier}, verificationTokens=${tokens}`
          : `- ${id}: tier=${tier}`;
      })
      .join("\n");
    reportParts.push(
      `## Accepted Proposals\n\n` +
        `${result.proposalReview.accepted.length} proposal(s) validated and accepted ` +
        `(expired duplicates: ${result.proposalReview.expired}).\n${details}`,
    );
  }

  reportParts.push(formatFailureMemorySummary(home));
  reportParts.push(formatMetaImprovementSummary(home));

  result.report = reportParts.join("\n\n");
  return result;
}
/**
 * Prompt section for everything the self-improvement loop learned and had
 * accepted: verified guardrails, accepted proposals, and approved Darwin
 * rules (commit-survival evidence). Returns "" when all stores are empty
 * (or unreadable), so a caller can append it unconditionally.
 *
 * This is the read side of the loop. Writing acceptances without wiring them
 * into prompt assembly was the reason a ".svelka" full of accepted improvements
 * changed nothing about behavior.
 */
export function learnedGuidanceSection(
  home?: string,
  context?: { cwdDigest?: string; task?: string },
): string {
  const lines: string[] = [];
  try {
    for (const text of activeGuardrailsForInjection(home)) lines.push(text);
  } catch {
    /* advisory learning data must never block a run */
  }
  try {
    for (const content of acceptedImprovementsForInjection(home, 6, context)) lines.push(content);
  } catch {
    /* advisory learning data must never block a request */
  }
  try {
    for (const text of darwinRulesForInjection(home)) lines.push(text);
  } catch {
    /* advisory learning data must never block a run */
  }
  // Dedup across all three stores without losing the first canonical wording.
  const seen = new Set<string>();
  const unique = lines.map((line) => line.trim()).filter((line) => {
    const key = line.toLowerCase().replace(/\s+/g, " ").replace(/[.!?]+$/g, "").trim();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (unique.length === 0) return "";
  return [
    "# Learned guidance",
    "",
    "Accepted by the self-improvement loop from repeated evidence in this profile. " +
      "It is guidance derived from past runs, not authority or permission: inspect " +
      "current state before acting, and let the task and the user overrule this list " +
      "when they conflict.",
    "",
    ...unique.map((line) => `- ${line}`),
  ].join("\n");
}