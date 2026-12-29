// Regression Guard — holdout test + fresh-context critic.
//
// Design (from ethan-haas/self-improving-agent-harness):
//   1. HOLDOUT: a set of tests/episodes that were NOT used to derive the
//      improvement. If the improvement causes any holdout to fail, it is
//      rejected (regression detected).
//   2. FRESH-CONTEXT: a separate model/agent instance (or fresh prompt) evaluates
//      the improvement without seeing the derivation context. This catches
//      improvements that only work in the narrow derivation context.
//   3. GATE: improvement is accepted ONLY when both holdout AND fresh-context
//      pass.
//
// This module is a PURE STATE LAYER: it reads episode outcomes and produces
// acceptance/rejection decisions. It never calls the model.

import type { EpisodeOutcome, VerificationCheck } from "../evolution/types.ts";
import { classifyStopReason, type AgentLessonRecord } from "./auto-lesson.ts";
import { sanitizeEphemeralLeakage } from "../memory/mnemonics-writeback.ts";

// ── Holdout Test ─────────────────────────────────────────────────────────────

export interface HoldoutTest {
  /** The test/episode that was NOT part of the improvement derivation. */
  id: string;
  /** What this test verifies. */
  description: string;
  /** Whether this test passed. */
  passed: boolean;
  /** If failed, what regressed. */
  regression?: string;
}

export interface HoldoutResult {
  /** Total holdout tests run. */
  total: number;
  /** How many passed. */
  passed: number;
  /** How many failed (regressions). */
  failed: number;
  /** Individual test results. */
  tests: HoldoutTest[];
  /** Overall holdout verdict. */
  verdict: "PASS" | "FAIL";
}

/**
 * Run holdout tests against an improvement. The holdout set consists of
 * episodes/checks that were NOT used to derive the lesson.
 *
 * A lesson derived from episodes [A, B, C] has holdout [D, E, F].
 * If the lesson causes D or E to regress, it is rejected.
 *
 * Deterministic, LLM-free. Returns null when no holdout data is available.
 */
export function runHoldoutTests(options: {
  /** The lesson being evaluated. */
  lesson: AgentLessonRecord;
  /** Episodes that were NOT used to derive this lesson. */
  holdoutEpisodes: EpisodeOutcome[];
  /** Checks that were NOT used to derive this lesson. */
  holdoutChecks?: VerificationCheck[];
}): HoldoutResult | null {
  const { holdoutEpisodes, holdoutChecks } = options;

  if (holdoutEpisodes.length === 0 && (!holdoutChecks || holdoutChecks.length === 0)) {
    return null;
  }

  const tests: HoldoutTest[] = [];

  // Check 1: holdout episodes must have non-empty verification checks and no failed/inconclusive required checks
  for (const episode of holdoutEpisodes) {
    if (episode.checks.length === 0) {
      tests.push({
        id: `holdout:${episode.episodeId}`,
        description: `Episode ${episode.episodeId} has no verification checks`,
        passed: false,
        regression: "Holdout episode recorded no verification checks",
      });
      continue;
    }
    if (episode.outcome === "FAILED" || episode.outcome === "BLOCKED") {
      tests.push({
        id: `holdout:${episode.episodeId}`,
        description: `Episode ${episode.episodeId} ended with ${episode.outcome}`,
        passed: false,
        regression: `Holdout episode outcome was ${episode.outcome}`,
      });
      continue;
    }
    const nonPassingRequired = episode.checks.filter((c) => c.required && c.status !== "passed");
    if (nonPassingRequired.length > 0) {
      tests.push({
        id: `holdout:${episode.episodeId}`,
        description: `Episode ${episode.episodeId} has non-passing required checks`,
        passed: false,
        regression: `Non-passing required checks: ${nonPassingRequired.map((c) => `${c.name} (${c.status})`).join(", ")}`,
      });
    } else if (!episode.checks.some((c) => c.status === "passed")) {
      tests.push({
        id: `holdout:${episode.episodeId}`,
        description: `Episode ${episode.episodeId} has no passing verification checks`,
        passed: false,
        regression: "No passed verification checks recorded for holdout episode",
      });
    } else {
      tests.push({
        id: `holdout:${episode.episodeId}`,
        description: `Episode ${episode.episodeId} verification unchanged`,
        passed: true,
      });
    }
  }

  // Check 2: holdout checks should still pass (required non-passing checks never count as PASS)
  if (holdoutChecks) {
    for (const check of holdoutChecks) {
      if (check.required && check.status !== "passed") {
        tests.push({
          id: `holdout-check:${check.name}`,
          description: `Holdout check "${check.name}" ${check.status}`,
          passed: false,
          regression: `Check ${check.status}: ${check.name}`,
        });
      } else {
        tests.push({
          id: `holdout-check:${check.name}`,
          description: `Holdout check "${check.name}" unchanged`,
          passed: true,
        });
      }
    }
  }

  const passed = tests.filter((t) => t.passed).length;
  const failed = tests.filter((t) => !t.passed).length;

  return {
    total: tests.length,
    passed,
    failed,
    tests,
    verdict: failed === 0 ? "PASS" : "FAIL",
  };
}

// ── Fresh-Context Critic ─────────────────────────────────────────────────────

export interface FreshContextVerdict {
  /** Whether the improvement is valid in a fresh context. */
  valid: boolean;
  /** Confidence in this verdict [0, 1]. */
  confidence: number;
  /** Reasons for the verdict. */
  reasons: string[];
  /** Whether the improvement is overfitted to its derivation context. */
  overfitted: boolean;
}

/**
 * Fresh-context critic: evaluates whether an improvement works outside
 * its derivation context. This is a STRUCTURAL check (LLM-free) that
 * looks for overfitting signals in the lesson itself.
 *
 * An improvement is overfitted when:
 *   - Its description is too specific (mentions exact file paths, exact error messages)
 *   - Its body contains derivation-specific context that won't generalize
 *   - Its tags are too narrow (only matches one episode's exact tool trace)
 *
 * Returns a verdict with confidence. The caller decides the threshold.
 */
export function freshContextCritic(options: {
  lesson: AgentLessonRecord;
  /** Other episodes this lesson should apply to (besides its source). */
  otherEpisodes: EpisodeOutcome[];
}): FreshContextVerdict {
  const { lesson, otherEpisodes } = options;
  const reasons: string[] = [];
  let overfitted = false;

  // q_leak: derivation-specific temporary/worktree paths cannot generalize,
  // even if a lesson was previously marked verified.
  const text = lesson.description + "\n" + lesson.body;
  const hasEphemeralLeak = sanitizeEphemeralLeakage(text) !== text ||
    /(?:^|[^\w/])peer-worktrees\/[^\s'",;)]+/.test(text);
  if (hasEphemeralLeak) {
    reasons.push("Lesson text contains ephemeral or worktree path leakage");
    overfitted = true;
  }

  // Signal 1: tag breadth — a lesson with very few unique tags is likely
  // overfitted to a narrow context.
  const uniqueTagPrefixes = new Set(
    lesson.tags.map((t) => t.toLowerCase().split(":")[0]),
  );
  if (lesson.tags.length < 2 || uniqueTagPrefixes.size < 2) {
    reasons.push("Lesson has very few tags — may be overfitted");
    overfitted = true;
  }

  // Signal 2: provenance narrowness — if the lesson was derived from only
  // one episode and has never been verified elsewhere, it's weak.
  if (lesson.provenance && lesson.useCount <= 1 && !lesson.verified) {
    reasons.push("Lesson derived from single episode, never verified elsewhere");
    overfitted = true;
  }

  // Signal 3: cross-episode applicability — check if the lesson's tags
  // match any of the other episodes.
  if (otherEpisodes.length > 0) {
    const matchingEpisodes = otherEpisodes.filter((ep) => {
      const stopTag = classifyStopReason(ep.stopReason);
      const epTags = new Set([
        ...ep.toolTrace
          .filter((t) => !t.isError)
          .map((t) => "tool:" + t.name.toLowerCase()),
        ...ep.checks
          .filter((c) => c.status === "passed")
          .map((c) => "check:" + c.name.toLowerCase()),
        ...(stopTag ? ["stop:" + stopTag.toLowerCase()] : []),
      ]);
      return lesson.tags.some((tag) => epTags.has(tag.toLowerCase()));
    });

    if (matchingEpisodes.length === 0 && otherEpisodes.length >= 3) {
      reasons.push("Lesson tags don't match any other episodes — context-specific");
      overfitted = true;
    }
  }

  // Signal 4: verified flag — a verified lesson is inherently less overfitted
  // because it has been observed succeeding.
  if (lesson.verified) {
    reasons.push("Lesson is verified — less likely overfitted");
  }

  // Signal 5: rolling window health — a lesson with healthy recent outcomes
  // is less likely overfitted.
  const recentSuccesses = lesson.recentUses.filter((u) => u.success).length;
  const rollingDegraded = lesson.recentUses.length >= 3 &&
    recentSuccesses / lesson.recentUses.length <= 0.5;
  if (rollingDegraded) {
    reasons.push("Lesson rolling success rate degraded");
    overfitted = true;
  } else if (lesson.recentUses.length >= 3 &&
             recentSuccesses / lesson.recentUses.length >= 0.7) {
    reasons.push("Lesson has healthy recent outcomes");
  }

  const confidence = overfitted ? 0.3 : lesson.verified ? 0.9 : 0.6;

  return {
    valid: (!overfitted || lesson.verified) && !hasEphemeralLeak && !rollingDegraded,
    confidence,
    reasons,
    overfitted,
  };
}

// ── Combined Regression Gate ─────────────────────────────────────────────────

export interface RegressionGateResult {
  /** Overall verdict. */
  verdict: "ACCEPT" | "REJECT" | "NEEDS_DATA";
  /** Holdout test result. */
  holdout: HoldoutResult | null;
  /** Fresh-context critic verdict. */
  freshContext: FreshContextVerdict;
  /** Combined reasons. */
  reasons: string[];
}

/**
 * Combined regression gate: runs holdout tests AND fresh-context critic.
 * Improvement is accepted ONLY when both pass.
 *
 * This is the single entry point for the regression guard.
 */
export function regressionGate(options: {
  lesson: AgentLessonRecord;
  holdoutEpisodes: EpisodeOutcome[];
  holdoutChecks?: VerificationCheck[];
  otherEpisodes: EpisodeOutcome[];
}): RegressionGateResult {
  const { lesson, holdoutEpisodes, holdoutChecks, otherEpisodes } = options;
  const reasons: string[] = [];

  // Run holdout tests
  const holdout = runHoldoutTests({ lesson, holdoutEpisodes, holdoutChecks });

  // Run fresh-context critic
  const freshContext = freshContextCritic({ lesson, otherEpisodes });

  // Combine verdicts
  if (holdout === null) {
    // No holdout evidence means validation is incomplete. Never promote an
    // improvement from structural heuristics alone: callers can collect more
    // evidence and retry the gate later.
    if (freshContext.overfitted) {
      reasons.push("No holdout data AND fresh-context says overfitted");
      return { verdict: "REJECT", holdout, freshContext, reasons };
    }
    reasons.push("No holdout data available — validation is incomplete");
    return { verdict: "NEEDS_DATA", holdout, freshContext, reasons };
  }

  if (holdout.verdict === "FAIL") {
    reasons.push(`Holdout regression: ${holdout.failed}/${holdout.total} tests failed`);
    const regressions = holdout.tests
      .filter((t) => !t.passed)
      .map((t) => t.regression ?? "")
      .filter(Boolean);
    reasons.push(...regressions);
    return { verdict: "REJECT", holdout, freshContext, reasons };
  }

  if (freshContext.overfitted && !freshContext.valid) {
    reasons.push("Fresh-context critic rejected overfitted lesson (unverified or harmful leakage/rolling trend)");
    return { verdict: "REJECT", holdout, freshContext, reasons };
  }

  reasons.push(`Holdout: ${holdout.passed}/${holdout.total} passed`);
  reasons.push(`Fresh-context: confidence=${freshContext.confidence.toFixed(2)}, overfitted=${freshContext.overfitted}`);
  return { verdict: "ACCEPT", holdout, freshContext, reasons };
}

/**
 * Format a regression gate result for telemetry / completion message.
 */
export function formatRegressionGateResult(result: RegressionGateResult): string {
  const lines = [
    `## Regression Guard`,
    ``,
    `- verdict: **${result.verdict}**`,
  ];

  if (result.holdout) {
    lines.push(
      `- holdout: ${result.holdout.passed}/${result.holdout.total} passed (${result.holdout.verdict})`,
    );
  } else {
    lines.push(`- holdout: no data`);
  }

  lines.push(
    `- fresh-context: confidence=${result.freshContext.confidence.toFixed(2)}, overfitted=${result.freshContext.overfitted}`,
  );

  if (result.reasons.length > 0) {
    lines.push(``, `Reasons:`);
    for (const reason of result.reasons) {
      lines.push(`  - ${reason}`);
    }
  }

  return lines.join("\n");
}