// Divergence Judge, Organ 4.
//
// Two jobs:
// 1. Compute divergence confidence; the further the shadow drifts from reality, the more confidence is discounted
// 2. Compute the exploration reward, preventing self-fulfilling prophecy

import { DOMAIN_BASE_RATES, type ShadowDomain } from "./types.ts";

// ---------------------------------------------------------------------------
// Divergence confidence, Bayesian update
// ---------------------------------------------------------------------------

/**
 * Compute the confidence that a shadow exploration is still tracking a
 * realistic counterfactual (not drifted into fantasy).
 *
 * P(divergence | shadow_path) =
 *   P(shadow_path | divergence) * P(divergence) / P(shadow_path)
 *
 * Simplified model:
 * - prior = DOMAIN_BASE_RATES[domain] (base rate of divergence)
 * - Each divergent step reduces confidence multiplicatively
 * - Path length beyond MAX_SANE_PATH increases discount
 *
 * Returns [0, 1], where 1 = shadow is highly realistic, 0 = drifted.
 */
export function divergenceConfidence(
  shadowPath: string[],
  realityPath: string[],
  domain: ShadowDomain,
): number {
  const prior = DOMAIN_BASE_RATES[domain] ?? 0.30;

  // If paths are identical, confidence is 1 (shadow tracked reality perfectly)
  const divergenceScore = pathDivergence(shadowPath, realityPath);

  // Confidence tracks how closely the shadow mirrored reality (likelihood). It
  // is NOT multiplied by the prior — doing so capped confidence at the domain
  // base rate (≤0.55), so a perfectly tracking shadow could never reach the
  // HIGH band. The prior only discounts volatile domains via domainReliability.
  const likelihood = Math.max(0.01, 1 - divergenceScore);

  // Path explosion penalty: if shadow explored WAY more than reality
  const MAX_SANE_RATIO = 5;
  const pathRatio = shadowPath.length / Math.max(1, realityPath.length);
  const explosionPenalty = pathRatio > MAX_SANE_RATIO
    ? MAX_SANE_RATIO / pathRatio
    : 1;

  const domainReliability = 1 - prior * 0.5;

  return clamp(likelihood * explosionPenalty * domainReliability, 0, 1);
}

/**
 * Compute how divergent two paths are [0, 1].
 * 0 = identical, 1 = completely different.
 * Uses Jaccard distance on action hashes + edit distance penalty.
 */
function pathDivergence(shadowPath: string[], realityPath: string[]): number {
  if (shadowPath.length === 0 && realityPath.length === 0) return 0;

  const shadowSet = new Set(shadowPath.map(hashAction));
  const realitySet = new Set(realityPath.map(hashAction));

  // Jaccard distance
  const intersection = new Set([...shadowSet].filter((x) => realitySet.has(x)));
  const union = new Set([...shadowSet, ...realitySet]);
  const jaccardDist = union.size === 0 ? 0 : 1 - intersection.size / union.size;

  // Length difference penalty
  const lenDiff = Math.abs(shadowPath.length - realityPath.length);
  const maxLen = Math.max(1, Math.max(shadowPath.length, realityPath.length));
  const lenPenalty = lenDiff / maxLen;

  // Weighted combination
  return jaccardDist * 0.7 + lenPenalty * 0.3;
}

// ---------------------------------------------------------------------------
// Exploration reward, novelty scoring (combats self-fulfilling prophecy)
// ---------------------------------------------------------------------------

/**
 * Score how "novel" a shadow's exploration path is compared to known paths.
 * Higher score = shadow found genuinely new territory.
 * Low score = shadow retraced known paths → deprioritize in prior feed.
 *
 * Uses average distance to K nearest known paths + unique action count.
 */
export function explorationReward(
  shadowPath: string[],
  knownPaths: string[][],
): number {
  if (knownPaths.length === 0) return 1.0; // First exploration = max reward
  if (shadowPath.length === 0) return 0;

  // Compute distances to all known paths
  const distances = knownPaths.map((kp) => pathDivergence(shadowPath, kp));
  distances.sort((a, b) => a - b);

  // Average distance to K nearest (K = min(3, knownPaths.length))
  const k = Math.min(3, distances.length);
  const avgDist = distances.slice(0, k).reduce((s, d) => s + d, 0) / k;

  // Unique actions in shadow not seen in any known path
  const allKnownActions = new Set(knownPaths.flat().map(hashAction));
  const uniqueCount = shadowPath.filter((a) => !allKnownActions.has(hashAction(a))).length;
  const uniqueRatio = uniqueCount / Math.max(1, shadowPath.length);

  // Weighted: distance to known * 0.5 + unique ratio * 0.5
  return clamp(avgDist * 0.5 + uniqueRatio * 0.5, 0, 1);
}
// ---------------------------------------------------------------------------
// Path hashing
// ---------------------------------------------------------------------------

/**
 * Deterministic hash of an action string.
 * Uses simple FNV-1a for speed (no crypto needed here).
 */
export function hashAction(action: string): string {
  let hash = 2166136261; // FNV offset basis (32-bit)
  for (let i = 0; i < action.length; i++) {
    hash ^= action.charCodeAt(i);
    hash = Math.imul(hash, 16777619); // FNV prime
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}
