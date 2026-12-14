// Prior Feed: synthesizes priors from shadow findings.
//
// Reads the Regret Ledger, filters by domain, sorts by exploration reward,
// and produces an additionalContext string for the model to see next turn.

import type { ToolCall } from "../types/core.ts";
import { readRegrets, queryRegretsByDomain } from "./regret-ledger.ts";
import { classifyToolCallStake } from "./world-forge.ts";

/**
 * Synthesize prior findings from the regret ledger into an additionalContext string.
 *
 * - Filters by domain relevance (using stake classifier + same-domain matching)
 * - Sorts by explorationReward DESC (most surprising first)
 * - Formats as concise bullet points
 * - Truncates to maxTokens
 *
 * Returns empty string if no relevant priors exist.
 */
export async function synthesizePriors(
  sessionId: string,
  currentToolCall: ToolCall,
  maxTokens: number = 500,
  home?: string,
): Promise<string> {
  // Get domain from the tool call
  const classification = classifyToolCallStake(currentToolCall);
  const domain = classification.domain ?? "general";

  // Read current session regrets
  const sessionRegrets = readRegrets(sessionId, home);
  const crossSession = queryRegretsByDomain(domain, 10, home);

  // Merge and deduplicate by shadowId, keeping the LAST entry so a deferred
  // re-score correction supersedes the shadow's spawn-time confidence.
  const latest = new Map<string, (typeof sessionRegrets)[number]>();
  for (const r of [...sessionRegrets, ...crossSession]) latest.set(r.shadowId, r);
  const all = [...latest.values()];

  // Usable priors only: skip balance/provider deaths and pure-kill noise so the
  // model never treats "402 Insufficient credits" as a decision edge.
  const relevant = all.filter(
    (r) =>
      (r.domain === domain || domain === "general") && isUsablePrior(r),
  );

  if (relevant.length === 0) return "";

  // Sort by explorationReward DESC (most novel/surprising first)
  relevant.sort((a, b) => b.explorationReward - a.explorationReward);

  // Take top N (max 5 priors)
  const top = relevant.slice(0, 5);

  // Format
  let result = `[SHADOW PRIORS, ${top.length} relevant counterfactual explorations]\n`;
  for (const entry of top) {
    const confPct = Math.round(entry.confidence * 100);
    const rewardIcon = entry.explorationReward > 0.7 ? "★" : entry.explorationReward > 0.4 ? "●" : "○";
    result += `${rewardIcon} Domain="${entry.domain}" (${confPct}% confidence): ${truncate(entry.finding, 120)}\n`;
  }

  // Truncate to maxTokens (rough: 4 chars per token)
  const maxChars = maxTokens * 4;
  if (result.length > maxChars) {
    result = result.slice(0, maxChars - 20) + "\n... (truncated)";
  }

  return result;
}
// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** A ledger entry worth feeding back to the model. */
export function isUsablePrior(entry: {
  killed: boolean;
  killReason?: string;
  confidence: number;
  finding: string;
}): boolean {
  if (!entry.finding || entry.finding === "(no output)") return false;
  if (entry.killed) {
    const kr = (entry.killReason ?? "").toLowerCase();
    // Provider/balance/auth failures are never decision intelligence.
    if (
      kr.includes("insufficient_credits") ||
      kr.includes("auth_error") ||
      kr.includes("rate_limit") ||
      kr.includes("provider_error") ||
      kr.includes("timeout") ||
      kr.includes("exception") ||
      kr.includes("crash")
    ) {
      return false;
    }
    // "low confidence" kills: skip, unreliable.
    if (kr.includes("low confidence") || kr === "") return false;
  }
  // Alive but near-zero conf still unusable.
  if (entry.confidence < 0.15) return false;
  const f = entry.finding.toLowerCase();
  if (
    f.includes("insufficient credits") ||
    f.includes("402") ||
    f.includes("sub-agent error")
  ) {
    return false;
  }
  return true;
}

function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen - 3) + "...";
}
