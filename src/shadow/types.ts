// Shadow Universe Engine, type definitions (5 organs).
//
// Layout:
//   ~/.svelka/regret-ledger/<session-uuid>.jsonl , the Regret Ledger
//   /tmp/svelka-shadow-<id>/                      , per-shadow sandbox temp
//
// Organ 1: Decision Tap, PostToolUse hook + explicit Shadow tool
// Organ 2: Universe Photographer, world-forge.ts
// Organ 3: Shadow Executors, oracle.ts (sub-agent)
// Organ 4: Divergence Judge, divergence.ts
// Organ 5: Regret Ledger, regret-ledger.ts

import type { ToolCall } from "../types/core.ts";
import type { SandboxSpec } from "../sandbox/index.ts";

/** Shadow decision domains. */
export type ShadowDomain = "pr" | "config" | "pricing" | "market" | "general";

/** Domain base rates (P(divergence) prior). */
export const DOMAIN_BASE_RATES: Record<ShadowDomain, number> = {
  pr: 0.35,       // ~35% of PRs diverge on the alternative path
  config: 0.42,   // Config changes carry high uncertainty
  pricing: 0.28,  // Pricing decisions are more predictable
  market: 0.55,   // Pazar tahminleri en belirsiz
  general: 0.30,
};

/** Resource budget, prevents combinatorial explosion. */
export interface ShadowBudget {
  /** Maximum concurrent shadows (K). */
  maxShadows: number;
  /** Maximum total shadows per session. */
  maxTotalShadows: number;
  /** Token budget per shadow. */
  maxTokensPerShadow: number;
  /** Wall-clock per shadow (ms). */
  maxMsPerShadow: number;
  /** The shadow is killed early once confidence drops below the threshold. */
  divergenceKillThreshold: number;
}
/** Counterfactual scenario, "what if it had gone this way". */
export interface Counterfactual {
  /** Human-readable: the alternative of what. */
  description: string;
  /** Domain. */
  domain: ShadowDomain;
  /** Summary of the original decision. */
  originalDecision: string;
  /** Summary of the alternative scenario. */
  alternativeScenario: string;
  /** Domain-specific context (PR number, config key, pricing model, etc.). */
  context: Record<string, unknown>;
}

/** Spec of a single shadow universe. */
export interface ShadowSpec {
  /** Benzersiz id. */
  id: string;
  /** Which tool call it derived from. */
  parentToolCall: ToolCall;
  /** "What-if" senaryosu. */
  counterfactual: Counterfactual;
  /** Strict sandbox profile for this shadow. */
  sandbox: SandboxSpec;
}

/** A shadow universe finding. */
export interface ShadowReport {
  shadowId: string;
  counterfactual: Counterfactual;
  /** The finding text synthesized by the oracle. */
  finding: string;
  /** Divergence confidence [0, 1]. */
  confidence: number;
  /** Exploration reward (novelty score), prevents self-fulfilling prophecy. */
  explorationReward: number;
  /** Tokens consumed. */
  tokensUsed: number;
  /** Was it killed early? */
  killed: boolean;
  /** Reason for early kill (if any). */
  killReason?: string;
  /** The decision path the shadow explored. */
  divergencePath: string[];
}

/** A Regret Ledger entry. */
export interface RegretEntry {
  timestamp: string;
  sessionId: string;
  shadowId: string;
  domain: ShadowDomain;
  parentToolCall: { name: string; input: Record<string, unknown> };
  counterfactual: Counterfactual;
  finding: string;
  confidence: number;
  explorationReward: number;
  tokensUsed: number;
  killed: boolean;
  killReason?: string;
  divergencePath: string[];
  /** Set on a deferred re-score: the shadowId whose confidence this entry
   *  supersedes, computed against the decision path that actually unfolded
   *  after the shadow was spawned (hindsight regret). */
  rescoreOf?: string;
}

/** Raw result of a single oracle run. */
export interface OracleFinding {
  shadowId: string;
  text: string;
  errored: boolean;
  errorMsg: string;
  tokensUsed: number;
  path: string[];
}

/** Shadow engine settings. */
export interface ShadowSettings {
  enabled: boolean;
  autoCapture: boolean;
  maxShadows: number;
  maxTotalShadows: number;
  maxTokensPerShadow: number;
  maxMsPerShadow: number;
  divergenceKillThreshold: number;
  /** Model used for shadows (falls back to the parent's if unset). */
  model?: string;
}

export const DEFAULT_SHADOW_SETTINGS: ShadowSettings = {
  enabled: true,
  autoCapture: false,
  maxShadows: 5,
  maxTotalShadows: 50,
  maxTokensPerShadow: 8000,
  maxMsPerShadow: 30_000,
  divergenceKillThreshold: 0.15,
};

/** Input for ShadowUniverse.spawn(). */
export interface SpawnInput {
  /** Domain. */
  domain: ShadowDomain;
  /** Counterfactual scenarios (max 5). */
  counterfactuals: string[];
  /** Maximum concurrent shadows (default 3). */
  maxShadows?: number;
  /** Which tool call it derived from (filled for auto-capture). */
  parentToolCall?: ToolCall;
}
