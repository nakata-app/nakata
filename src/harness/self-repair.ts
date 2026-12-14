// Self-Repair Loop — automatic failure diagnosis, fix, and re-verification.
//
// Design:
//   1. DETECT: verification returns FAIL/REJECT (from the AGI harness)
//   2. DIAGNOSE: classify the failure type from tool trace + checks + stopReason
//   3. FIX: select and apply a repair strategy (deterministic, LLM-free)
//   4. RE-VERIFY: run verification again on the proposed fix
//   5. ESCALATE: if re-verification still fails, escalate to user
//
// This module is a PURE STATE LAYER: it never calls the model. It reads
// episode outcomes and produces repair instructions that the agent loop can
// execute. The actual fix application happens in the agent's next turn.
//
// Integration: called from the evolution observer hook after every FAILED/
// BLOCKED episode, BEFORE autoHarnessEpisode (so the lesson system sees
// the repair attempt as a separate episode).

import type { EpisodeOutcome } from "../evolution/types.ts";
import {
  classifyStopReason,
} from "./auto-lesson.ts";

// ── Failure Classification ───────────────────────────────────────────────────

export type FailureClass =
  | "provider_error"       // 429, 500, timeout, stream stall
  | "tool_error"           // tool execution failed
  | "incomplete_work"      // task not finished
  | "regression"           // check that previously passed now fails
  | "permission_denied"    // permission gate blocked the action
  | "unknown";

export interface FailureDiagnosis {
  failureClass: FailureClass;
  /** Concrete signal that triggered the classification. */
  signal: string;
  /** Tools that errored in the episode. */
  failedTools: string[];
  /** Checks that failed. */
  failedChecks: string[];
  /** Whether this is a retriable failure (vs. needs user intervention). */
  retriable: boolean;
  /** Suggested repair strategy. */
  strategy: RepairStrategy;
}

export type RepairStrategy =
  | "retry_with_backoff"     // provider error → wait and retry
  | "switch_provider"        // provider unreliable → use different provider
  | "revert_and_retry"       // regression → revert changes, retry
  | "narrow_scope"           // incomplete → break into smaller steps
  | "fix_tool_error"         // tool error → diagnose and fix the tool call
  | "accept_and_continue"    // claim reject → fix the claim, continue
  | "escalate_to_user"       // needs human judgment
  | "none";                  // not retriable

/**
 * Classify a failed episode into a failure class and suggest a repair strategy.
 * Deterministic, LLM-free, never throws.
 */
export function diagnoseFailure(episode: EpisodeOutcome): FailureDiagnosis {
  const failedTools = episode.toolTrace
    .filter((t) => t.isError)
    .map((t) => t.name)
    .filter((name, i, all) => all.indexOf(name) === i);

  const failedChecks = episode.checks
    .filter((c) => c.status === "failed")
    .map((c) => c.name);

  const stopClass = classifyStopReason(episode.stopReason);

  // Permission/auth boundaries require user authorization, not a workaround.
  // The episode trace retains tool names rather than error output.
  const denied = /\b(?:permission\s+denied|eacces|eperm|unauthorized|forbidden|sandbox\s+blocked|access\s+denied|izin\s+verilmedi|yetki)\b/i;
  if (episode.outcome === "BLOCKED" &&
      (denied.test(episode.stopReason) || failedTools.some((name) => denied.test(name)))) {
    return {
      failureClass: "permission_denied",
      signal: episode.stopReason || "Permission denied by: " + failedTools.join(", "),
      failedTools,
      failedChecks,
      retriable: false,
      strategy: "escalate_to_user",
    };
  }

  // Provider, context and loop signals take precedence over workspace heuristics.
  const persistentProviderError = /\b(?:502|503|504|529|overload\w*|model\s+şu\s+anda\s+dolu|service\s+unavailable|bad\s+gateway|gateway\s+timeout|quota\s+exceeded|insufficient_quota|billing|capacity)\b/i.test(episode.stopReason);
  if (stopClass === "rate_limit" || stopClass === "provider_overload" ||
      stopClass === "stream_stall" || stopClass === "aborted" || persistentProviderError) {
    return {
      failureClass: "provider_error",
      signal: episode.stopReason,
      failedTools,
      failedChecks,
      retriable: true,
      strategy: stopClass === "provider_overload" || persistentProviderError
        ? "switch_provider" : "retry_with_backoff",
    };
  }

  // Cover common variants not yet recognized by the shared classifier.
  if (stopClass === "context_overflow" ||
      /\b(?:maximum\s+context(?:\s+length)?|context\s+length\s+exceeded|token\s+limit|prompt\s+too\s+long)\b/i.test(episode.stopReason)) {
    return {
      failureClass: "incomplete_work",
      signal: "Context overflow: " + episode.stopReason,
      failedTools,
      failedChecks,
      retriable: true,
      strategy: "narrow_scope",
    };
  }
  if (stopClass === "loop_detected" ||
      /\b(?:oscillating\s+loop|stalled\s+poll|loop\s+detected)\b/i.test(episode.stopReason)) {
    return {
      failureClass: "incomplete_work",
      signal: "Loop detected: " + episode.stopReason,
      failedTools,
      failedChecks,
      retriable: true,
      strategy: "narrow_scope",
    };
  }

  // Tool errors → diagnose which tool and suggest fix
  if (failedTools.length > 0) {
    const hasEditFailure = failedTools.some(
      (t) => t === "Edit" || t === "Write" || t === "MultiEdit",
    );
    if (hasEditFailure) {
      return {
        failureClass: "tool_error",
        signal: `Edit tools failed: ${failedTools.join(", ")}`,
        failedTools,
        failedChecks,
        retriable: true,
        strategy: "fix_tool_error",
      };
    }
    return {
      failureClass: "tool_error",
      signal: `Tool errors: ${failedTools.join(", ")}`,
      failedTools,
      failedChecks,
      retriable: true,
      strategy: "fix_tool_error",
    };
  }

  // Failed checks with no mutations cannot have regressed because of this
  // episode: fix the rejected claim/check instead of reverting unrelated work.
  if (failedChecks.length > 0) {
    const changed = episode.mutations.length > 0 ||
      episode.workspace.beforeHash !== episode.workspace.afterHash;
    return {
      failureClass: changed ? "regression" : "incomplete_work",
      signal: "Checks failed: " + failedChecks.join("; "),
      failedTools,
      failedChecks,
      retriable: true,
      strategy: changed ? "revert_and_retry" : "accept_and_continue",
    };
  }

  // Turn cap reached → narrow scope
  if (stopClass === "turn_cap") {
    return {
      failureClass: "incomplete_work",
      signal: "Turn cap exceeded",
      failedTools,
      failedChecks,
      retriable: true,
      strategy: "narrow_scope",
    };
  }

  // Terminal error
  if (stopClass === "terminal_error") {
    return {
      failureClass: "unknown",
      signal: episode.stopReason,
      failedTools,
      failedChecks,
      retriable: false,
      strategy: "escalate_to_user",
    };
  }

  // No mutations produced → incomplete or conversational
  if (episode.mutations.length === 0) {
    return {
      failureClass: "incomplete_work",
      signal: "No workspace mutations",
      failedTools,
      failedChecks,
      retriable: true,
      strategy: "narrow_scope",
    };
  }

  return {
    failureClass: "unknown",
    signal: episode.stopReason || "Unknown failure",
    failedTools,
    failedChecks,
    retriable: false,
    strategy: "escalate_to_user",
  };
}

// ── Repair Instruction Generation ────────────────────────────────────────────

export interface RepairInstruction {
  /** What to do next. */
  action: string;
  /** Why this action is needed. */
  rationale: string;
  /** The failure class this addresses. */
  failureClass: FailureClass;
  /** Strategy used. */
  strategy: RepairStrategy;
  /** Whether this instruction can be auto-applied or needs user confirmation. */
  requiresConfirmation: boolean;
  /** Estimated turns to complete the repair. */
  estimatedTurns: number;
}

/**
 * Generate a repair instruction from a diagnosis. The instruction is a
 * structured prompt fragment that the agent can execute in its next turn.
 * Deterministic, LLM-free.
 */
export function generateRepairInstruction(
  diagnosis: FailureDiagnosis,
  episode: EpisodeOutcome,
): RepairInstruction {
  switch (diagnosis.strategy) {
    case "retry_with_backoff":
      return {
        action: `Wait and retry the last operation. Provider error: ${diagnosis.signal}. Do not repeat the exact same request immediately.`,
        rationale: `Provider returned an error (${diagnosis.signal}). A backoff retry avoids the rate limit.`,
        failureClass: diagnosis.failureClass,
        strategy: diagnosis.strategy,
        requiresConfirmation: false,
        estimatedTurns: 1,
      };

    case "switch_provider":
      return {
        action: "Switch to a different provider/model and retry the operation.",
        rationale: `Current provider is unreliable: ${diagnosis.signal}.`,
        failureClass: diagnosis.failureClass,
        strategy: diagnosis.strategy,
        requiresConfirmation: false,
        estimatedTurns: 2,
      };

    case "revert_and_retry":
      return {
        action: `Revert the recent changes (git checkout or undo) and retry with a different approach. Failed checks: ${diagnosis.failedChecks.join(", ")}.`,
        rationale: "A regression was detected — previous changes broke something. Reverting is safer than patching.",
        failureClass: diagnosis.failureClass,
        strategy: diagnosis.strategy,
        requiresConfirmation: true,
        estimatedTurns: 3,
      };

    case "narrow_scope":
      return {
        action: "Break the task into smaller steps. Complete one step, verify it, then proceed to the next.",
        rationale: "The task was too large for a single turn. Narrowing scope prevents turn-cap exhaustion.",
        failureClass: diagnosis.failureClass,
        strategy: diagnosis.strategy,
        requiresConfirmation: false,
        estimatedTurns: 2,
      };

    case "fix_tool_error":
      return {
        action: `Fix the tool call that failed. Erroring tools: ${diagnosis.failedTools.join(", ")}. Read the error output, correct the input, and retry.`,
        rationale: `Tool execution failed. The error message contains the root cause.`,
        failureClass: diagnosis.failureClass,
        strategy: diagnosis.strategy,
        requiresConfirmation: false,
        estimatedTurns: 1,
      };

    case "accept_and_continue":
      return {
        action: "Review the rejected claim, fix the issue, and resubmit. Do not claim completion until verification passes.",
        rationale: `Claim was rejected: ${diagnosis.signal}. The work may be partially done.`,
        failureClass: diagnosis.failureClass,
        strategy: diagnosis.strategy,
        requiresConfirmation: false,
        estimatedTurns: 2,
      };

    case "escalate_to_user":
      return {
        action: "Report the failure to the user and ask for guidance. Include the diagnosis and what was attempted.",
        rationale: "This failure type requires human judgment.",
        failureClass: diagnosis.failureClass,
        strategy: diagnosis.strategy,
        requiresConfirmation: true,
        estimatedTurns: 0,
      };

    case "none":
    default:
      return {
        action: "Cannot auto-repair. Report to user.",
        rationale: "No viable repair strategy identified.",
        failureClass: diagnosis.failureClass,
        strategy: diagnosis.strategy,
        requiresConfirmation: true,
        estimatedTurns: 0,
      };
  }
}

// ── Self-Repair Result ───────────────────────────────────────────────────────

export interface SelfRepairResult {
  /** Whether a repair was attempted. */
  attempted: boolean;
  /** The diagnosis. */
  diagnosis: FailureDiagnosis;
  /** The repair instruction. */
  instruction: RepairInstruction;
  /** Whether the repair requires user confirmation. */
  needsUser: boolean;
}

/**
 * Entry point: given a failed episode, diagnose and generate a repair plan.
 * Returns null when the episode is not failed (nothing to repair).
 */
export function attemptSelfRepair(episode: EpisodeOutcome): SelfRepairResult | null {
  if (episode.outcome === "VERIFIED" || episode.outcome === "INCONCLUSIVE") {
    return null;
  }

  const diagnosis = diagnoseFailure(episode);
  const instruction = generateRepairInstruction(diagnosis, episode);

  return {
    attempted: true,
    diagnosis,
    instruction,
    needsUser: instruction.requiresConfirmation,
  };
}

/**
 * Format a self-repair result for the completion message / telemetry.
 */
export function formatSelfRepairResult(result: SelfRepairResult): string {
  const lines = [
    `## Self-Repair`,
    ``,
    `- failure class: ${result.diagnosis.failureClass}`,
    `- strategy: ${result.diagnosis.strategy}`,
    `- signal: ${result.diagnosis.signal}`,
    `- retriable: ${result.diagnosis.retriable}`,
    `- needs user: ${result.needsUser}`,
    ``,
    `### Repair instruction`,
    result.instruction.action,
    ``,
    `> ${result.instruction.rationale}`,
  ];
  return lines.join("\n");
}