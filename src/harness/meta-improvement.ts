// Meta-Improvement Loop — detect patterns across episodes and optimize
// prompts, tools, and workflows.
//
// Design (from AutoAgent meta-agent framework):
//   1. OBSERVE: collect episode outcomes over a sliding window
//   2. ANALYZE: detect structural patterns (tool misuse, prompt drift, cost spikes)
//   3. PROPOSE: generate improvement proposals (prompt edits, tool additions, workflow changes)
//   4. VALIDATE: run regression guard before accepting
//   5. ACCEPT: persist only validated proposal state; source/config application is separate
//
// This module is a PURE STATE LAYER: it never calls the model. It analyzes
// episode traces and produces improvement proposals that the agent can apply.
//
// Store layout (~/.svelka/meta-improvement/):
//   episodes.jsonl      — sliding window of recent episode summaries
//   proposals.json      — improvement proposals (mutable)
//   applied.json        — accepted improvements (mutable)
//   proposal-log.jsonl  — every proposal create/accept/reject, append-only

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runtimeHome } from "../profile/runtime.ts";
import { redactSecrets } from "../agent/secret-guard.ts";
import type { EpisodeOutcome } from "../evolution/types.ts";
import { atomicWriteFile } from "../utils/atomic-write.ts";
import { withDirLock } from "../utils/dir-lock.ts";
import { resolveNakataStateDir } from "../utils/nakata-state-dir.ts";
import { assertNoSymlinkAncestors } from "../utils/private-path.ts";

// ── Types ────────────────────────────────────────────────────────────────────

export type ImprovementDomain = "prompt" | "tool_selection" | "workflow" | "error_handling";

export type ProposalStatus =
  | "proposed"
  | "validated"
  | "accepted"
  | "rejected"
  | "expired";

export interface EpisodeSummary {
  episodeId: string;
  timestamp: string;
  outcome: string;
  toolCalls: string[];
  failedTools: string[];
  failedChecks: string[];
  mutations: number;
  durationMs: number;
  tokens: { input: number; output: number };
  stopReason: string;
  cwdDigest?: string;
}

export type PromotionDecision = "scoped" | "promote" | "reject" | "needs_data";

export type PromotionTier = "scoped" | "permanent";

export interface ImprovementScope {
  cwdDigest?: string;
  domainTokens?: string[];
}

export interface PromotionEvidence {
  proposalId?: string;
  evaluationId?: string;
  proposalHash: string;
  baselineHash: string;
  fixed: number;
  negativeFlips: number;
  heldOutDelta?: number;
  noiseFloor?: number;
  baselineMeasurements?: readonly number[];
  verificationTokens: number;
}

export interface EvaluationLedgerEntry {
  evaluationId: string;
  proposalId: string;
  proposalHash: string;
  baselineHash: string;
  decision: PromotionDecision;
  accepted: boolean;
  verificationTokens: number;
  recordedAt: string;
}

/**
 * CLS-RSI (arXiv:2612.35114) two-speed promotion gate:
 * - Wake: paired task comparison with fixed > negativeFlips -> "scoped"
 * - Sleep: held-out delta within calibrated noiseFloor -> "promote"
 * - Regression (negativeFlips >= fixed or heldOutDelta < -noiseFloor) -> "reject"
 * - Incomplete hashes/metrics -> "needs_data"
 */
export function evaluatePromotion(evidence: PromotionEvidence): PromotionDecision {
  if (!evidence.proposalHash.trim() || !evidence.baselineHash.trim()) {
    return "needs_data";
  }
  if (
    !Number.isFinite(evidence.fixed) ||
    !Number.isFinite(evidence.negativeFlips) ||
    !Number.isFinite(evidence.verificationTokens) ||
    evidence.fixed < 0 ||
    evidence.negativeFlips < 0 ||
    evidence.verificationTokens < 0
  ) {
    return "reject";
  }
  if (evidence.heldOutDelta !== undefined && !Number.isFinite(evidence.heldOutDelta)) {
    return "reject";
  }
  if (
    evidence.noiseFloor !== undefined &&
    (!Number.isFinite(evidence.noiseFloor) || evidence.noiseFloor < 0)
  ) {
    return "reject";
  }
  if (evidence.negativeFlips > 0 && evidence.fixed <= evidence.negativeFlips) {
    return "reject";
  }
  if (evidence.heldOutDelta !== undefined) {
    const floor = evidence.noiseFloor ?? 0;
    if (evidence.heldOutDelta < -floor) return "reject";
    if (evidence.fixed > evidence.negativeFlips) return "promote";
    return "needs_data";
  }
  if (evidence.fixed > evidence.negativeFlips) return "scoped";
  return "needs_data";
}

export interface ImprovementProposal {
  id: string;
  createdAt: string;
  domain: ImprovementDomain;
  status: ProposalStatus;
  /** What the improvement proposes. */
  description: string;
  /** The pattern that triggered this proposal. */
  triggerPattern: string;
  /** Evidence: episodes that support this proposal. */
  evidenceEpisodeIds: string[];
  /** Confidence based on evidence count and consistency. */
  confidence: number;
  /** The actual improvement to apply (prompt edit, tool config, etc.). */
  improvement: {
    type: "add_to_prompt" | "add_tool_config" | "modify_workflow" | "add_guardrail";
    target: string; // file path or config key
    content: string; // the actual change
  };
  /** Whether this has been validated by regression guard. */
  validated: boolean;
  /** When accepted/applied. */
  appliedAt?: string;
  /** CLS-RSI promotion tier: "scoped" (Wake) or "permanent" (Sleep held-out verified). */
  promotionTier?: PromotionTier;
  promotionDecision?: PromotionDecision;
  verificationTokens?: number;
  promotionEvidenceHash?: string;
  /** Canonical hash of domain + improvement payload. */
  proposalHash?: string;
  /** Baseline version bound during Wake/Sleep evaluation. */
  baselineHash?: string;
  /** Repo/task scope restricting "scoped" (Wake) prompt injection. */
  scope?: ImprovementScope;
  /** Set when holdout validation rejected this proposal (blocks future Wake/Sleep re-accept). */
  holdoutRejected?: boolean;
  rejectionReason?: string;
  /** Provenance: the counter-free key of the detected pattern this came from */
  patternKey?: string;
}

export interface MetaPaths {
  root: string;
  episodes: string;
  proposals: string;
  applied: string;
  proposalLog: string;
  evaluations: string;
}

export function computeProposalHash(
  proposal: Pick<ImprovementProposal, "domain" | "improvement">,
): string {
  return `sha256:${createHash("sha256")
    .update(
      JSON.stringify({
        domain: proposal.domain,
        type: proposal.improvement.type,
        target: proposal.improvement.target,
        content: proposal.improvement.content,
      }),
    )
    .digest("hex")
    .slice(0, 24)}`;
}

// ── Paths ────────────────────────────────────────────────────────────────────

const SLIDING_WINDOW = 50; // last N episodes to analyze
const MIN_EVIDENCE = 3;   // minimum episodes to form a proposal
const CONFIDENCE_THRESHOLD = 0.6;
export const PROPOSAL_LOG_WINDOW = 1000;

/** Once a pattern has minimum independent evidence, it must be actionable. */
function confidenceFromEvidence(count: number): number {
  return Math.min(1, Number((CONFIDENCE_THRESHOLD + (count - MIN_EVIDENCE) * 0.08).toFixed(4)));
}

function metaPaths(home: string = runtimeHome()): MetaPaths {
  const root = join(resolveNakataStateDir(home), "meta-improvement");
  return {
    root,
    episodes: join(root, "episodes.jsonl"),
    proposals: join(root, "proposals.json"),
    applied: join(root, "applied.json"),
    proposalLog: join(root, "proposal-log.jsonl"),
    evaluations: join(root, "evaluations.json"),
  };
}

const META_LABEL = "meta-improvement store";

function ensurePaths(paths: MetaPaths): void {
  assertNoSymlinkAncestors(paths.root, META_LABEL);
  mkdirSync(paths.root, { recursive: true, mode: 0o700 });
  assertNoSymlinkAncestors(paths.root, META_LABEL);
}

function readJsonArray<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  assertNoSymlinkAncestors(path, META_LABEL);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`${META_LABEL} is corrupt: ${path}`);
  }
  if (!Array.isArray(parsed)) throw new Error(`${META_LABEL} expected an array: ${path}`);
  return parsed as T[];
}

function writeJsonArray<T>(path: string, data: T[]): void {
  assertNoSymlinkAncestors(path, META_LABEL);
  atomicWriteFile(path, JSON.stringify(data, null, 2) + "\n");
}

function recentLogSlice<T>(existing: readonly T[], appended: readonly T[]): T[] {
  if (appended.length >= PROPOSAL_LOG_WINDOW) {
    return appended.slice(-PROPOSAL_LOG_WINDOW);
  }
  const keepExisting = PROPOSAL_LOG_WINDOW - appended.length;
  return existing.length > keepExisting
    ? [...existing.slice(-keepExisting), ...appended]
    : [...existing, ...appended];
}

function appendMetaLogBatch(path: string, values: readonly unknown[]): void {
  if (values.length === 0) return;
  assertNoSymlinkAncestors(path, META_LABEL);
  // Validate every existing JSONL line before replacing anything. The store
  // lock serializes writers; atomic rename prevents partial log truncation.
  const existing = readJsonLines<unknown>(path);
  const recent = recentLogSlice(existing, values);
  atomicWriteFile(path, recent.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
}

function appendMetaLog(path: string, value: unknown): void {
  appendMetaLogBatch(path, [value]);
}

function withMetaLock<T>(home: string, callback: (paths: MetaPaths) => T): T {
  const paths = metaPaths(home);
  ensurePaths(paths);
  const lock = join(paths.root, ".store.lock");
  assertNoSymlinkAncestors(lock, META_LABEL);
  return withDirLock(lock, () => callback(paths));
}

// ── Episode Recording ────────────────────────────────────────────────────────

/**
 * Summarize an episode into a compact summary for the sliding window.
 */
export function summarizeEpisode(episode: EpisodeOutcome): EpisodeSummary {
  return {
    episodeId: episode.episodeId,
    timestamp: episode.finishedAt,
    outcome: episode.outcome,
    toolCalls: episode.toolTrace.map((t) => redactSecrets(t.name).text),
    failedTools: [...new Set(episode.toolTrace
      .filter((t) => t.isError)
      .map((t) => redactSecrets(t.name).text))],
    failedChecks: [...new Set(episode.checks
      .filter((c) => c.status === "failed")
      .map((c) => redactSecrets(c.name).text))],
    mutations: episode.mutations.length,
    durationMs: episode.durationMs,
    tokens: episode.tokens,
    stopReason: redactSecrets(episode.stopReason).text,
    ...(episode.repository?.cwdDigest ? { cwdDigest: episode.repository.cwdDigest } : {}),
  };
}

/**
 * Record an episode in the sliding window. Keeps only the last SLIDING_WINDOW.
 */
export function recordEpisode(
  episode: EpisodeOutcome,
  home: string = runtimeHome(),
): void {
  withMetaLock(home, (paths) => {
    const all = readJsonLines<EpisodeSummary>(paths.episodes);
    if (all.some((entry) => entry.episodeId === episode.episodeId)) return;

    const summary = summarizeEpisode(episode);
    const trimmed = [...all, summary].slice(-SLIDING_WINDOW);
    atomicWriteFile(
      paths.episodes,
      trimmed.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
    );
  });
}

function readJsonLines<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  assertNoSymlinkAncestors(path, META_LABEL);
  const content = readFileSync(path, "utf8").trim();
  if (!content) return [];
  try {
    return content.split("\n").map((line) => JSON.parse(line) as T);
  } catch {
    throw new Error(`${META_LABEL} JSONL is corrupt: ${path}`);
  }
}

// ── Pattern Analysis ─────────────────────────────────────────────────────────

export interface DetectedPattern {
  domain: ImprovementDomain;
  /**
   * Counter-free, stable identity of the pattern (for example
   * `tool_selection:tool-failures:Bash`). `pattern` and `evidence` carry live
   * counts and episode ids and therefore change every run; the key never does,
   * which is what makes proposal dedup meaningful.
   */
  key: string;
  /** Human-readable description, counter-free, for logs and proposal text. */
  pattern: string;
  evidence: string[];
  episodeIds: string[];
  confidence: number;
}

/**
 * Analyze the sliding window of episodes and detect improvement patterns.
 * Deterministic, LLM-free.
 */
export function analyzePatterns(home: string = runtimeHome()): DetectedPattern[] {
  const paths = metaPaths(home);
  const episodes = readJsonLines<EpisodeSummary>(paths.episodes);
  if (episodes.length < MIN_EVIDENCE) return [];

  const patterns: DetectedPattern[] = [];

  // Pattern 1: Tool misuse — same tool fails repeatedly
  const toolFailures = new Map<string, string[]>();
  for (const ep of episodes) {
    // Legacy JSONL can contain duplicate failures and raw tool names.
    for (const tool of new Set(ep.failedTools.map((name) => redactSecrets(name).text))) {
      const existing = toolFailures.get(tool) ?? [];
      existing.push(ep.episodeId);
      toolFailures.set(tool, existing);
    }
  }
  for (const [tool, episodeIds] of toolFailures) {
    if (episodeIds.length >= MIN_EVIDENCE) {
      const confidence = confidenceFromEvidence(episodeIds.length);
      patterns.push({
        domain: "tool_selection",
        key: `tool_selection:tool-failures:${tool}`,
        pattern: `Tool "${tool}" keeps failing in recent episodes`,
        evidence: [`Tool "${tool}" failed ${episodeIds.length} times`],
        episodeIds,
        confidence,
      });
    }
  }

  // Pattern 2: Incomplete work — only failed/blocked attempts with evidence
  // that the model or a tool actually ran. Provider setup failures and
  // interrupted/inconclusive runs must not become workflow evidence.
  const incompleteEpisodes = episodes.filter(
    (ep) =>
      (ep.outcome === "FAILED" || ep.outcome === "BLOCKED") &&
      ep.mutations === 0 &&
      (ep.tokens.input > 0 || ep.tokens.output > 0 || ep.toolCalls.length > 0),
  );
  if (incompleteEpisodes.length >= MIN_EVIDENCE) {
    const confidence = confidenceFromEvidence(incompleteEpisodes.length);
    patterns.push({
      domain: "workflow",
      key: "workflow:no-mutations",
      pattern: `Recent episodes produced no mutations`,
      evidence: [
        `Episodes: ${incompleteEpisodes.map((e) => e.episodeId.slice(0, 8)).join(", ")}`,
      ],
      episodeIds: incompleteEpisodes.map((e) => e.episodeId),
      confidence,
    });
  }

  // Pattern 3: Cost spikes — use a lower-quantile baseline so the spikes
  // themselves cannot inflate the threshold and hide repeated outliers.
  const tokenCounts = episodes.map((ep) => ep.tokens.input + ep.tokens.output);
  const sortedTokens = [...tokenCounts].sort((a, b) => a - b);
  const medianTokens = sortedTokens[Math.floor((sortedTokens.length - 1) / 2)] ?? 0;
  const avgTokens = tokenCounts.reduce((a, b) => a + b, 0) / tokenCounts.length;
  const baselineTokens = sortedTokens[Math.floor((sortedTokens.length - 1) * 0.35)]
    || medianTokens || avgTokens;
  const highTokenEpisodes = baselineTokens > 0
    ? episodes.filter((ep) => (ep.tokens.input + ep.tokens.output) > baselineTokens * 3)
    : [];
  if (highTokenEpisodes.length >= MIN_EVIDENCE) {
    const confidence = confidenceFromEvidence(highTokenEpisodes.length);
    patterns.push({
      domain: "prompt",
      key: "prompt:token-spike",
      pattern: `Recent episodes used 3x baseline tokens`,
      evidence: [
        `Baseline: ${Math.round(baselineTokens)} tokens (average: ${Math.round(avgTokens)})`,
        `High: ${highTokenEpisodes.map((e) => `${e.episodeId.slice(0, 8)}(${e.tokens.input + e.tokens.output})`).join(", ")}`,
      ],
      episodeIds: highTokenEpisodes.map((e) => e.episodeId),
      confidence,
    });
  }

  // Pattern 4: Provider errors — both rate limits and unavailable capacity.
  const providerMarkers = [
    "429", "503", "529", "rate limit", "quota", "overloaded",
    "model şu anda dolu", "stream stalled", "hung connection",
  ];
  const providerErrors = episodes.filter((ep) =>
    providerMarkers.some((marker) => ep.stopReason.toLowerCase().includes(marker)));
  if (providerErrors.length >= MIN_EVIDENCE) {
    const confidence = confidenceFromEvidence(providerErrors.length);
    patterns.push({
      domain: "error_handling",
      key: "error_handling:provider-rate-limit",
      pattern: `Recent episodes hit provider rate limits`,
      evidence: [
        `Errors: ${providerErrors.map((e) => redactSecrets(e.stopReason).text).slice(0, 3).join("; ")}`,
      ],
      episodeIds: providerErrors.map((e) => e.episodeId),
      confidence,
    });
  }

  // Pattern 5: Check failures — same check fails repeatedly
  const checkFailures = new Map<string, string[]>();
  for (const ep of episodes) {
    // Historical episodes need per-episode dedup and secret redaction too.
    for (const check of new Set(ep.failedChecks.map((name) => redactSecrets(name).text))) {
      const existing = checkFailures.get(check) ?? [];
      existing.push(ep.episodeId);
      checkFailures.set(check, existing);
    }
  }
  for (const [check, episodeIds] of checkFailures) {
    if (episodeIds.length >= MIN_EVIDENCE) {
      const confidence = confidenceFromEvidence(episodeIds.length);
      patterns.push({
        domain: "error_handling",
        key: `error_handling:check-failures:${check}`,
        pattern: `Check "${check}" keeps failing in recent episodes`,
        evidence: [`Check "${check}" failed ${episodeIds.length} times`],
        episodeIds,
        confidence,
      });
    }
  }

  return patterns;
}

// ── Proposal Generation ──────────────────────────────────────────────────────

const SCOPE_STOPWORDS = new Set([
  "the", "and", "for", "from", "with", "into", "when", "that", "this", "before",
  "after", "if", "of", "to", "in", "on", "by", "or", "is", "are", "be", "not",
  "do", "recent", "episodes", "tool", "keeps", "failing", "produced", "no",
  "check", "investigate", "repeated", "failures", "consider", "alternatives",
  "verify", "input", "format", "file", "existence", "choose", "supported",
  "alternative", "inspect", "its", "output", "fix", "underlying", "cause",
  "rerun", "proceeding", "break", "tasks", "smaller", "steps", "avoid",
  "incomplete", "work", "turn", "sub", "complete", "them", "incrementally",
  "optimize", "usage", "being", "more", "concise", "read", "files", "selectively",
  "entirely", "use", "grep", "glob", "locate", "relevant", "sections", "reading",
  "handle", "errors", "switching", "models", "backing", "off", "switch",
  "different", "model", "provider", "back", "blindly", "retry", "same", "request",
  "tool_selection", "error_handling", "workflow", "prompt", "failures",
]);

export function extractProposalDomainTokens(...parts: readonly string[]): string[] {
  const out = new Set<string>();
  for (const part of parts) {
    for (const raw of part.toLowerCase().match(/[a-z0-9_.-]+/g) ?? []) {
      const cleaned = raw.replace(/^[._-]+|[._-]+$/g, "");
      if (cleaned.length < 2 || SCOPE_STOPWORDS.has(cleaned)) continue;
      out.add(cleaned);
    }
  }
  return [...out];
}

function inferProposalScope(
  pattern: DetectedPattern,
  proposal: Pick<ImprovementProposal, "description" | "improvement">,
  episodesById: ReadonlyMap<string, EpisodeSummary>,
  fallbackCwdDigest?: string,
): ImprovementScope {
  const cwdDigests = new Set<string>();
  for (const id of pattern.episodeIds) {
    const digest = episodesById.get(id)?.cwdDigest;
    if (digest) cwdDigests.add(digest);
  }
  const cwdDigest =
    cwdDigests.size === 1
      ? [...cwdDigests][0]
      : cwdDigests.size === 0 && fallbackCwdDigest
        ? fallbackCwdDigest
        : undefined;
  const domainTokens = extractProposalDomainTokens(
    pattern.key,
    pattern.pattern,
    proposal.description,
    proposal.improvement.content,
  );
  return {
    ...(cwdDigest ? { cwdDigest } : {}),
    ...(domainTokens.length > 0 ? { domainTokens } : {}),
  };
}

/**
 * Generate improvement proposals from detected patterns.
 */
export function generateProposals(
  home: string = runtimeHome(),
  options?: { cwdDigest?: string },
): ImprovementProposal[] {
  return withMetaLock(home, (paths) => {
    const patterns = analyzePatterns(home);
    const episodes = readJsonLines<EpisodeSummary>(paths.episodes);
    const episodesById = new Map(episodes.map((ep) => [ep.episodeId, ep]));
    const existing = readJsonArray<ImprovementProposal>(paths.proposals);
    // Identity is the improvement PAYLOAD (domain + rule text), never the
    // live-count pattern text. Dedup on the text meant every episode produced a
    // fresh copy of the same pattern (69 proposals over ~4 distinct rules, 0
    // ever accepted). Using the payload also groups proposals written by the
    // buggy version, whose triggerPattern text differs by counter.
    const existingIdentities = new Set(existing.map(improvementIdentity));
    const openByIdentity = new Map(existing
      .filter((entry) => entry.status === "proposed" || entry.status === "validated")
      .map((entry) => [improvementIdentity(entry), entry]));
    const newProposals: ImprovementProposal[] = [];

    const pendingLogs: unknown[] = [];

    for (const pattern of patterns) {
      if (pattern.confidence < CONFIDENCE_THRESHOLD) continue;

      const proposal = proposalFromPattern(pattern);
      if (!proposal) continue;
      proposal.proposalHash = computeProposalHash(proposal);
      proposal.scope = inferProposalScope(pattern, proposal, episodesById, options?.cwdDigest);
      const identity = improvementIdentity(proposal);
      const open = openByIdentity.get(identity);
      if (open) {
        // Repeated evidence reinforces the same pending proposal; never
        // create a duplicate or revive a terminal proposal.
        open.evidenceEpisodeIds = [...new Set([...open.evidenceEpisodeIds, ...proposal.evidenceEpisodeIds])];
        open.confidence = Math.max(open.confidence, proposal.confidence);
        open.proposalHash = open.proposalHash ?? proposal.proposalHash;
        if (open.scope?.cwdDigest && proposal.scope?.cwdDigest && open.scope.cwdDigest !== proposal.scope.cwdDigest) {
          delete open.scope.cwdDigest;
        }
        continue;
      }
      if (existingIdentities.has(identity)) continue;
      newProposals.push(proposal);
      existing.push(proposal);
      existingIdentities.add(identity);
      openByIdentity.set(identity, proposal);
      pendingLogs.push({
        at: proposal.createdAt,
        action: "create",
        proposalId: proposal.id,
        domain: proposal.domain,
        confidence: proposal.confidence,
      });
    }

    writeJsonArray(paths.proposals, existing);
    appendMetaLogBatch(paths.proposalLog, pendingLogs);
    return newProposals;
  });
}

function proposalFromPattern(pattern: DetectedPattern): ImprovementProposal | null {
  const id = `proposal-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const now = new Date().toISOString();
  // Old episode histories may contain unredacted names and stop reasons.
  const safePattern = redactSecrets(pattern.pattern).text;
  const safeKey = redactSecrets(pattern.key).text;
  const safeEpisodeIds = pattern.episodeIds.map((episodeId) => redactSecrets(episodeId).text);

  if (pattern.domain === "error_handling" && safeKey.startsWith("error_handling:check-failures:")) {
    const check = redactSecrets(safeKey.slice("error_handling:check-failures:".length)).text;
    return {
      id, createdAt: now, domain: "error_handling", status: "proposed",
      description: `Investigate repeated failures of check "${check}".`,
      triggerPattern: safePattern,
      patternKey: safeKey,
      evidenceEpisodeIds: safeEpisodeIds,
      confidence: pattern.confidence,
      improvement: {
        type: "add_guardrail",
        target: "error handling section",
        content: `When check "${check}" fails, inspect its output, fix the underlying cause, and rerun that check before proceeding.`,
      },
      validated: false,
    };
  }

  switch (pattern.domain) {
    case "tool_selection": {
      const tool = redactSecrets(safeKey.startsWith("tool_selection:tool-failures:")
        ? safeKey.slice("tool_selection:tool-failures:".length)
        : safePattern).text;
      return {
        id,
        createdAt: now,
        domain: "tool_selection",
        status: "proposed",
        description: `Investigate failures of tool "${tool}" and consider alternatives.`,
        triggerPattern: safePattern,
        patternKey: safeKey,
        evidenceEpisodeIds: safeEpisodeIds,
        confidence: pattern.confidence,
        improvement: {
          type: "add_guardrail",
          target: "~/.svelka/failure-memory/guardrails.json",
          content: `Before using tool "${tool}", verify input format and file existence; if failures persist, choose a supported alternative.`,
        },
        validated: false,
      };
    }

    case "workflow":
      return {
        id,
        createdAt: now,
        domain: "workflow",
        status: "proposed",
        description: `Break tasks into smaller steps to avoid incomplete work.`,
        triggerPattern: safePattern,
        patternKey: safeKey,
        evidenceEpisodeIds: safeEpisodeIds,
        confidence: pattern.confidence,
        improvement: {
          type: "modify_workflow",
          target: "SVELKA.md",
          content: `When a task produces no mutations in a turn, break it into smaller sub-tasks and complete them incrementally.`,
        },
        validated: false,
      };

    case "prompt":
      return {
        id,
        createdAt: now,
        domain: "prompt",
        status: "proposed",
        description: `Optimize token usage by being more concise in tool inputs.`,
        triggerPattern: safePattern,
        patternKey: safeKey,
        evidenceEpisodeIds: safeEpisodeIds,
        confidence: pattern.confidence,
        improvement: {
          type: "add_to_prompt",
          target: "system prompt",
          content: `Be concise in tool inputs. Read files selectively, not entirely. Use grep/glob to locate relevant sections before reading.`,
        },
        validated: false,
      };

    case "error_handling":
      return {
        id,
        createdAt: now,
        domain: "error_handling",
        status: "proposed",
        description: `Handle provider errors by switching models or backing off.`,
        triggerPattern: safePattern,
        patternKey: safeKey,
        evidenceEpisodeIds: safeEpisodeIds,
        confidence: pattern.confidence,
        improvement: {
          type: "add_to_prompt",
          target: "error handling section",
          content: `On provider error (429, timeout), switch to a different model/provider or back off. Do not blindly retry the same request.`,
        },
        validated: false,
      };

    default:
      return null;
  }
}

/**
 * Deterministic validation gate for a proposal.
 *
 * A proposal stands on its own evidence, with no model call: at least
 * MIN_EVIDENCE DISTINCT episodes, confidence at or above
 * CONFIDENCE_THRESHOLD, and a concrete non-empty improvement payload. This is
 * the step that never existed, which is why `validated` was always false and
 * `acceptProposal` (fail-closed on it) could never accept anything.
 *
 * Fail-closed: unknown id, already-terminal status, or weak evidence -> false.
 */
export function validateProposal(
  proposalId: string,
  home: string = runtimeHome(),
): boolean {
  return withMetaLock(home, (paths) => {
    const proposals = readJsonArray<ImprovementProposal>(paths.proposals);
    const proposal = proposals.find((p) => p.id === proposalId);
    if (!proposal) return false;
    if (proposal.holdoutRejected || proposal.status === "accepted" || proposal.status === "rejected" || proposal.status === "expired") return false;
    if (proposal.validated && proposal.status === "validated") return true;

    const distinctEpisodes = new Set(proposal.evidenceEpisodeIds).size;
    if (distinctEpisodes < MIN_EVIDENCE) return false;
    if (proposal.confidence < CONFIDENCE_THRESHOLD) return false;
    if (!proposal.improvement.content.trim()) return false;
    if (!proposal.improvement.target.trim()) return false;

    proposal.validated = true;
    proposal.status = "validated";
    proposal.proposalHash = proposal.proposalHash ?? computeProposalHash(proposal);
    writeJsonArray(paths.proposals, proposals);
    appendMetaLog(paths.proposalLog, {
      at: new Date().toISOString(),
      action: "validate",
      proposalId: proposal.id,
      domain: proposal.domain,
      evidenceEpisodes: distinctEpisodes,
      confidence: proposal.confidence,
    });
    return true;
  });
}

export interface MetaPromotionBatchContext {
  readonly root: string;
  readonly proposalsById: ReadonlyMap<string, ImprovementProposal>;
  hasEvaluation(evaluationId: string): EvaluationLedgerEntry | undefined;
  accept(proposalId: string, promotion?: PromotionEvidence): boolean;
  reject(proposalId: string, reason: string): boolean;
  flush(): void;
}

function createMetaBatchContext(paths: MetaPaths): MetaPromotionBatchContext {
  const proposals = readJsonArray<ImprovementProposal>(paths.proposals);
  const proposalsById = new Map<string, ImprovementProposal>();
  for (const proposal of proposals) {
    if (!proposalsById.has(proposal.id)) {
      proposalsById.set(proposal.id, proposal);
    }
  }

  let hashToIds: Map<string, Set<string>> | null = null;
  let applied: ImprovementProposal[] | null = null;
  let appliedIndexById: Map<string, number> | null = null;
  let hasDuplicateAppliedIds = false;
  let ledger: EvaluationLedgerEntry[] | null = null;
  let evalById: Map<string, EvaluationLedgerEntry> | null = null;

  let proposalsDirty = false;
  let appliedDirty = false;
  let evalDirty = false;
  const pendingLogs: unknown[] = [];

  const ensureHashIndex = (): Map<string, Set<string>> => {
    if (hashToIds) return hashToIds;
    hashToIds = new Map();
    for (const other of proposals) {
      const hash = other.proposalHash ?? computeProposalHash(other);
      let ids = hashToIds.get(hash);
      if (!ids) {
        ids = new Set();
        hashToIds.set(hash, ids);
      }
      ids.add(other.id);
    }
    return hashToIds;
  };

  const ensureLedger = (): { ledger: EvaluationLedgerEntry[]; evalById: Map<string, EvaluationLedgerEntry> } => {
    if (!ledger || !evalById) {
      ledger = readJsonArray<EvaluationLedgerEntry>(paths.evaluations);
      evalById = new Map();
      for (const entry of ledger) {
        if (!evalById.has(entry.evaluationId)) {
          evalById.set(entry.evaluationId, entry);
        }
      }
    }
    return { ledger, evalById };
  };

  const ensureApplied = (): { applied: ImprovementProposal[]; appliedIndexById: Map<string, number> } => {
    if (!applied || !appliedIndexById) {
      applied = readJsonArray<ImprovementProposal>(paths.applied);
      appliedIndexById = new Map();
      for (let i = 0; i < applied.length; i++) {
        const id = applied[i]!.id;
        if (appliedIndexById.has(id)) {
          hasDuplicateAppliedIds = true;
        } else {
          appliedIndexById.set(id, i);
        }
      }
    }
    return { applied, appliedIndexById };
  };

  const flush = (): void => {
    let recentLog: unknown[] | null = null;
    if (pendingLogs.length > 0) {
      assertNoSymlinkAncestors(paths.proposalLog, META_LABEL);
      const existingLog = readJsonLines<unknown>(paths.proposalLog);
      recentLog = recentLogSlice(existingLog, pendingLogs);
    }
    if (proposalsDirty) {
      writeJsonArray(paths.proposals, proposals);
      proposalsDirty = false;
    }
    if (appliedDirty && applied) {
      writeJsonArray(paths.applied, applied);
      appliedDirty = false;
    }
    if (evalDirty && ledger) {
      writeJsonArray(paths.evaluations, ledger);
      evalDirty = false;
    }
    if (recentLog !== null) {
      atomicWriteFile(paths.proposalLog, recentLog.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
      pendingLogs.length = 0;
    }
  };

  const hasEvaluation = (evaluationId: string): EvaluationLedgerEntry | undefined => {
    const trimmed = evaluationId.trim();
    if (!trimmed) return undefined;
    return ensureLedger().evalById.get(trimmed);
  };

  const accept = (proposalId: string, promotion?: PromotionEvidence): boolean => {
    const proposal = proposalsById.get(proposalId);
    if (!proposal) return false;
    if (proposal.holdoutRejected || proposal.status === "rejected" || proposal.status === "expired") return false;

    if (promotion !== undefined) {
      const evalId = promotion.evaluationId?.trim() || undefined;
      const ledgerState = ensureLedger();
      if (evalId) {
        const seen = ledgerState.evalById.get(evalId);
        if (seen) {
          return seen.proposalId === proposalId && seen.accepted && proposal.status === "accepted";
        }
      }

      if (promotion.proposalId !== undefined && promotion.proposalId !== proposalId) {
        return false;
      }

      const canonicalHash = proposal.proposalHash ?? computeProposalHash(proposal);
      const matchingIds = ensureHashIndex().get(promotion.proposalHash);
      const matchesDifferentProposal = matchingIds
        ? matchingIds.size > 1 || (matchingIds.size === 1 && !matchingIds.has(proposalId))
        : false;
      if (matchesDifferentProposal && promotion.proposalHash !== canonicalHash) {
        return false;
      }
      if (evalId !== undefined && promotion.proposalHash !== canonicalHash) {
        return false;
      }
      if (
        proposal.promotionEvidenceHash &&
        proposal.promotionEvidenceHash !== promotion.proposalHash
      ) {
        return false;
      }
      if (
        proposal.baselineHash &&
        proposal.baselineHash !== promotion.baselineHash &&
        proposal.promotionTier === "scoped" &&
        promotion.heldOutDelta !== undefined
      ) {
        return false;
      }

      const calibratedNoise =
        promotion.noiseFloor === undefined &&
        promotion.baselineMeasurements &&
        promotion.baselineMeasurements.length >= 2
          ? computeBaselineNoiseFloor(promotion.baselineMeasurements)
          : promotion.noiseFloor;
      const resolvedPromotion: PromotionEvidence =
        calibratedNoise !== promotion.noiseFloor
          ? { ...promotion, noiseFloor: calibratedNoise }
          : promotion;

      const decision = evaluatePromotion(resolvedPromotion);
      const tokenCost = Math.max(
        0,
        Number.isFinite(resolvedPromotion.verificationTokens) ? resolvedPromotion.verificationTokens : 0,
      );

      if (decision === "reject") {
        proposal.verificationTokens = (proposal.verificationTokens ?? 0) + tokenCost;
        proposal.status = "rejected";
        proposal.holdoutRejected = resolvedPromotion.heldOutDelta !== undefined;
        proposal.rejectionReason = "cls_rsi_regression";
        proposal.promotionDecision = "reject";
        delete proposal.promotionTier;
        proposalsDirty = true;

        const appliedState = ensureApplied();
        const appliedIdx = appliedState.appliedIndexById.get(proposal.id);
        if (appliedIdx !== undefined) {
          if (hasDuplicateAppliedIds) {
            applied = appliedState.applied.filter((entry) => entry.id !== proposal.id);
            appliedIndexById = new Map();
            hasDuplicateAppliedIds = false;
            for (let i = 0; i < applied.length; i++) {
              const id = applied[i]!.id;
              if (appliedIndexById.has(id)) hasDuplicateAppliedIds = true;
              else appliedIndexById.set(id, i);
            }
          } else {
            appliedState.applied.splice(appliedIdx, 1);
            appliedState.appliedIndexById.delete(proposal.id);
            for (let i = appliedIdx; i < appliedState.applied.length; i++) {
              appliedState.appliedIndexById.set(appliedState.applied[i]!.id, i);
            }
          }
          appliedDirty = true;
        }
        if (evalId) {
          const entry: EvaluationLedgerEntry = {
            evaluationId: evalId,
            proposalId: proposal.id,
            proposalHash: resolvedPromotion.proposalHash,
            baselineHash: resolvedPromotion.baselineHash,
            decision,
            accepted: false,
            verificationTokens: tokenCost,
            recordedAt: new Date().toISOString(),
          };
          ledgerState.ledger.push(entry);
          ledgerState.evalById.set(evalId, entry);
          evalDirty = true;
        }
        pendingLogs.push({
          at: new Date().toISOString(),
          action: "reject",
          proposalId: proposal.id,
          domain: proposal.domain,
          reason: "cls_rsi_regression",
          verificationTokens: tokenCost,
        });
        return false;
      }

      if (decision === "needs_data") {
        proposal.verificationTokens = (proposal.verificationTokens ?? 0) + tokenCost;
        proposal.promotionDecision = "needs_data";
        proposalsDirty = true;
        if (evalId) {
          const entry: EvaluationLedgerEntry = {
            evaluationId: evalId,
            proposalId: proposal.id,
            proposalHash: resolvedPromotion.proposalHash,
            baselineHash: resolvedPromotion.baselineHash,
            decision,
            accepted: false,
            verificationTokens: tokenCost,
            recordedAt: new Date().toISOString(),
          };
          ledgerState.ledger.push(entry);
          ledgerState.evalById.set(evalId, entry);
          evalDirty = true;
        }
        return false;
      }

      const nextTier: PromotionTier = decision === "promote" ? "permanent" : "scoped";
      if (proposal.status !== "accepted" && (!proposal.validated || proposal.status !== "validated")) {
        return false;
      }

      const now = new Date().toISOString();
      const firstAccept = proposal.status !== "accepted";
      const prevTier = proposal.promotionTier;
      proposal.verificationTokens = (proposal.verificationTokens ?? 0) + tokenCost;
      proposal.status = "accepted";
      proposal.appliedAt = proposal.appliedAt ?? now;
      proposal.promotionTier =
        proposal.promotionTier === "permanent" ? "permanent" : nextTier;
      proposal.promotionDecision = decision;
      proposal.promotionEvidenceHash = resolvedPromotion.proposalHash;
      proposal.proposalHash = canonicalHash;
      proposal.baselineHash = resolvedPromotion.baselineHash;
      proposalsDirty = true;

      const appliedState = ensureApplied();
      const idx = appliedState.appliedIndexById.get(proposal.id);
      if (idx !== undefined) {
        appliedState.applied[idx] = proposal;
      } else {
        appliedState.appliedIndexById.set(proposal.id, appliedState.applied.length);
        appliedState.applied.push(proposal);
      }
      appliedDirty = true;

      if (evalId) {
        const entry: EvaluationLedgerEntry = {
          evaluationId: evalId,
          proposalId: proposal.id,
          proposalHash: resolvedPromotion.proposalHash,
          baselineHash: resolvedPromotion.baselineHash,
          decision,
          accepted: true,
          verificationTokens: tokenCost,
          recordedAt: now,
        };
        ledgerState.ledger.push(entry);
        ledgerState.evalById.set(evalId, entry);
        evalDirty = true;
      }

      if (firstAccept || (prevTier !== "permanent" && proposal.promotionTier === "permanent")) {
        pendingLogs.push({
          at: now,
          action: "accept",
          proposalId: proposal.id,
          domain: proposal.domain,
          promotionTier: proposal.promotionTier,
          promotionDecision: decision,
          verificationTokens: proposal.verificationTokens,
        });
      }
      return true;
    }

    if (proposal.status === "accepted") return true;
    if (!proposal.validated || proposal.status !== "validated") return false;

    proposal.status = "accepted";
    proposal.appliedAt = new Date().toISOString();
    proposal.promotionTier = proposal.promotionTier ?? "scoped";
    proposal.promotionDecision = proposal.promotionDecision ?? "scoped";
    proposalsDirty = true;

    const appliedState = ensureApplied();
    if (!appliedState.appliedIndexById.has(proposal.id)) {
      appliedState.appliedIndexById.set(proposal.id, appliedState.applied.length);
      appliedState.applied.push(proposal);
      appliedDirty = true;
    }

    pendingLogs.push({
      at: proposal.appliedAt,
      action: "accept",
      proposalId: proposal.id,
      domain: proposal.domain,
      promotionTier: proposal.promotionTier,
    });
    return true;
  };

  const reject = (proposalId: string, reason: string): boolean => {
    const proposal = proposalsById.get(proposalId);
    if (!proposal) return false;
    if (proposal.status === "rejected") return true;
    if (proposal.status === "accepted" || proposal.status === "expired") return false;

    proposal.status = "rejected";
    proposalsDirty = true;
    pendingLogs.push({
      at: new Date().toISOString(),
      action: "reject",
      proposalId: proposal.id,
      reason,
    });
    return true;
  };

  return {
    root: paths.root,
    proposalsById,
    hasEvaluation,
    accept,
    reject,
    flush,
  };
}

/**
 * Execute multiple proposal accept/reject decisions under a single store lock,
 * coalescing reads and flushing modified JSON/JSONL files once at the end.
 */
export function withMetaPromotionBatch<T>(
  home: string = runtimeHome(),
  fn: (ctx: MetaPromotionBatchContext) => T,
): T {
  return withMetaLock(home, (paths) => {
    const ctx = createMetaBatchContext(paths);
    const result = fn(ctx);
    ctx.flush();
    return result;
  });
}

/**
 * Accept a validated proposal into durable evidence. This does not mutate source/config.
 * Without Sleep held-out PromotionEvidence, proposals remain strictly "scoped" (Wake)
 * and never receive unverified "permanent" promotion.
 */
export function acceptProposal(
  proposalId: string,
  home: string = runtimeHome(),
  promotion?: PromotionEvidence,
): boolean {
  return withMetaPromotionBatch(home, (ctx) => ctx.accept(proposalId, promotion));
}

/**
 * Reject a proposal.
 */
export function rejectProposal(
  proposalId: string,
  reason: string,
  home: string = runtimeHome(),
): boolean {
  return withMetaPromotionBatch(home, (ctx) => ctx.reject(proposalId, reason));
}

/**
 * Identity used to group proposals that would apply the same change.
 *
 * Deliberately the improvement payload (domain + rule text), not the pattern
 * text: `triggerPattern` embeds live counters ("...failed in 42 recent
 * episodes") and therefore differs for every episode of the same pattern, which
 * is what let one rule balloon into dozens of proposals. The payload is stable
 * per domain, so this also groups the historical duplicates.
 */
function improvementIdentity(proposal: ImprovementProposal): string {
  return `${proposal.domain}:${proposal.improvement.content.trim()}`;
}

/**
 * Identity-level reconciliation over the WHOLE store, run before anything is
 * validated or accepted.
 *
 * Three classes of duplicate have to be resolved, and all three were observed
 * on a live profile:
 *   1. many PENDING copies of one rule — the counter-embedded dedup bug left 70
 *      of them, so accepting without this would accept every copy;
 *   2. a late PENDING copy of a rule that is ALREADY ACCEPTED — a runtime that
 *      still runs the old generation path (the deployed binary, a peer session)
 *      keeps minting these even after the generation side is fixed. Accepting
 *      one would apply the same rule twice and inflate `applied.json`;
 *   3. two ACCEPTED entries for one rule (the same duplicate that was accepted
 *      before this reconciliation existed) — keep the earliest, expire the rest
 *      and drop them from `applied.json` so the durable record stays one-per-rule.
 * Within a class the newest pending copy and the EARLIEST accepted copy win.
 */
function reconcileProposals(
  paths: MetaPaths,
  proposals: ImprovementProposal[],
): number {
  const pendingLogs: unknown[] = [];
  const expire = (proposal: ImprovementProposal, reason: string): void => {
    proposal.status = "expired";
    pendingLogs.push({
      at: new Date().toISOString(),
      action: "expire",
      proposalId: proposal.id,
      domain: proposal.domain,
      reason,
    });
  };

  const earliestAccepted = new Map<string, ImprovementProposal>();
  for (const proposal of proposals) {
    if (proposal.status !== "accepted") continue;
    const key = improvementIdentity(proposal);
    const current = earliestAccepted.get(key);
    if (!current || proposal.createdAt < current.createdAt ||
      (proposal.createdAt === current.createdAt && proposal.id < current.id)) {
      earliestAccepted.set(key, proposal);
    }
  }

  // Both proposed and validated are open states. For equal timestamps prefer
  // validated, then a stable lexical ID tie-break instead of input order.
  const newestOpen = new Map<string, ImprovementProposal>();
  for (const proposal of proposals) {
    if (proposal.status !== "proposed" && proposal.status !== "validated") continue;
    const key = improvementIdentity(proposal);
    const current = newestOpen.get(key);
    if (!current || proposal.createdAt > current.createdAt ||
      (proposal.createdAt === current.createdAt && (
        (proposal.status === "validated" && current.status !== "validated") ||
        (proposal.status === current.status && proposal.id < current.id)
      ))) {
      newestOpen.set(key, proposal);
    }
  }

  let expired = 0;
  for (const proposal of proposals) {
    const key = improvementIdentity(proposal);
    if (proposal.status === "accepted") {
      if (earliestAccepted.get(key)?.id === proposal.id) continue;
      expire(proposal, "duplicate of the earliest accepted proposal for the same rule");
      expired += 1;
      continue;
    }
    if (proposal.status !== "proposed" && proposal.status !== "validated") continue;
    if (earliestAccepted.has(key)) {
      expire(proposal, "rule already accepted; must not be applied twice");
      expired += 1;
      continue;
    }
    if (newestOpen.get(key)?.id === proposal.id) continue;
    expire(proposal, "superseded by a newer proposal for the same rule");
    expired += 1;
  }

  if (expired > 0) writeJsonArray(paths.proposals, proposals);
  appendMetaLogBatch(paths.proposalLog, pendingLogs);

  // `applied.json` is read for prompt injection; it must mirror the surviving
  // accepted set instead of keeping entries this pass just expired.
  const expiredIds = new Set(
    proposals.filter((proposal) => proposal.status === "expired").map((proposal) => proposal.id),
  );
  const applied = readJsonArray<ImprovementProposal>(paths.applied);
  const kept = applied.filter((entry) => !expiredIds.has(entry.id));
  if (kept.length !== applied.length) writeJsonArray(paths.applied, kept);

  return expired;
}

/**
 * Close the loop: drop stale duplicates, validate every pending proposal, and
 * accept the ones whose evidence holds. This step is what was missing —
 * proposals were generated and then sat in `proposed` forever (68 of them, 0
 * accepted), so nothing the meta-improvement loop detected ever reached the
 * prompt. Deterministic and idempotent: a second run finds nothing new.
 *
 * Reconciliation runs first (see reconcileProposals) so a stale or already
 * applied duplicate can never be accepted ahead of the proposal that carries
 * the real evidence, and so the store shrinks back to one proposal per rule
 * instead of growing without bound.
 */
/**
 * Persist holdout failure decisions: permanently reject pending or unpromoted
 * ("scoped") proposals and strip them from `applied.json` so subsequent normal
 * turns cannot promote/inject them.
 */
export function rejectProposalsOnHoldout(
  home: string = runtimeHome(),
  options?: { reason?: string; proposalIds?: readonly string[] },
): string[] {
  return withMetaLock(home, (paths) => {
    const proposals = readJsonArray<ImprovementProposal>(paths.proposals);
    const filterIds = options?.proposalIds ? new Set(options.proposalIds) : null;
    const reason = options?.reason ?? "holdout_regression";
    const rejectedIds: string[] = [];
    const pendingLogs: unknown[] = [];
    const now = new Date().toISOString();
    for (const proposal of proposals) {
      if (filterIds && !filterIds.has(proposal.id)) continue;
      if (proposal.status === "rejected" || proposal.status === "expired") continue;
      if (proposal.status === "accepted" && proposal.promotionTier === "permanent") continue;
      proposal.status = "rejected";
      proposal.holdoutRejected = true;
      proposal.rejectionReason = reason;
      proposal.promotionDecision = "reject";
      delete proposal.promotionTier;
      rejectedIds.push(proposal.id);
      pendingLogs.push({
        at: now,
        action: "reject",
        proposalId: proposal.id,
        domain: proposal.domain,
        reason,
      });
    }
    if (rejectedIds.length > 0) {
      writeJsonArray(paths.proposals, proposals);
      const rejectedSet = new Set(rejectedIds);
      const applied = readJsonArray<ImprovementProposal>(paths.applied);
      const kept = applied.filter((entry) => !rejectedSet.has(entry.id));
      if (kept.length !== applied.length) {
        writeJsonArray(paths.applied, kept);
      }
      appendMetaLogBatch(paths.proposalLog, pendingLogs);
    }
    return rejectedIds;
  });
}

export function reviewProposals(
  home: string = runtimeHome(),
  options?: {
    promotionByProposalId?: Record<string, PromotionEvidence>;
    defaultPromotion?: PromotionEvidence;
  },
): {
  validated: string[];
  accepted: string[];
  expired: number;
} {
  const hasSleepPromotionEvidence = Boolean(
    options?.defaultPromotion ||
      (options?.promotionByProposalId && Object.keys(options.promotionByProposalId).length > 0),
  );
  const pending = withMetaLock(home, (paths) => {
    const proposals = readJsonArray<ImprovementProposal>(paths.proposals);
    const expired = reconcileProposals(paths, proposals);
    return {
      expired,
      open: proposals
        .filter(
          (p) =>
            !p.holdoutRejected &&
            (p.status === "proposed" ||
              p.status === "validated" ||
              (hasSleepPromotionEvidence &&
                p.status === "accepted" &&
                p.promotionTier === "scoped")),
        )
        .map((p) => ({ id: p.id, status: p.status })),
    };
  });

  const validated: string[] = [];
  const accepted: string[] = [];
  for (const candidate of pending.open) {
    // validateProposal/acceptProposal each take the store lock themselves.
    if (candidate.status === "proposed" && !validateProposal(candidate.id, home)) continue;
    if (candidate.status === "proposed") validated.push(candidate.id);
    const promotion =
      options?.promotionByProposalId?.[candidate.id] ??
      (options?.defaultPromotion &&
      (!options.defaultPromotion.proposalId || options.defaultPromotion.proposalId === candidate.id)
        ? options.defaultPromotion
        : undefined);
    // Do not advance an already-accepted "scoped" entry without matching promotion evidence.
    if (candidate.status === "accepted" && !promotion) continue;
    if (acceptProposal(candidate.id, home, promotion)) accepted.push(candidate.id);
  }
  return { validated, accepted, expired: pending.expired };
}

/** Read durable accepted proposals (including promotionTier and verificationTokens). */
export function listAppliedProposals(home: string = runtimeHome()): ImprovementProposal[] {
  return readJsonArray<ImprovementProposal>(metaPaths(home).applied);
}

/**
 * Compute empirical re-evaluation noise floor (SE) over repeated baseline
 * pass-rate measurements for a single `baselineHash`.
 */
export function computeBaselineNoiseFloor(
  samplePassRates: readonly number[],
  minFloor = 0.01,
  maxFloor = 0.25,
): number | undefined {
  const valid = samplePassRates.filter((v) => Number.isFinite(v) && v >= 0 && v <= 1);
  if (valid.length < 2) return undefined;
  const mean = valid.reduce((a, b) => a + b, 0) / valid.length;
  const variance = valid.reduce((sum, x) => sum + (x - mean) ** 2, 0) / (valid.length - 1);
  const se = Math.sqrt(variance / valid.length);
  return Math.min(maxFloor, Math.max(minFloor, Number(se.toFixed(4))));
}

/**
 * Accepted improvements, in prompt-ready text form. `applied.json` is the
 * durable record the proposal loop writes; this is the read side that makes an
 * acceptance observable to the model instead of a write nobody consumes.
 * Duplicate payloads (several patterns can share one rule) are collapsed.
 * When `context` is supplied, "scoped" (Wake) improvements require matching repo
 * and task scope, whereas verified "permanent" rules inject across tasks/repos.
 */
export function acceptedImprovementsForInjection(
  home: string = runtimeHome(),
  limit = 6,
  context?: { cwdDigest?: string; task?: string },
): string[] {
  if (!Number.isFinite(limit) || limit <= 0) return [];
  const taskTokens = context?.task ? new Set(extractProposalDomainTokens(context.task)) : null;
  const applied = readJsonArray<ImprovementProposal>(metaPaths(home).applied)
    .filter((proposal) => {
      if (proposal.holdoutRejected) return false;
      if (!context) return true;
      if (proposal.promotionTier === "permanent") return true;
      if (proposal.scope?.cwdDigest) {
        if (!context.cwdDigest || proposal.scope.cwdDigest !== context.cwdDigest) {
          return false;
        }
      }
      if (proposal.scope?.domainTokens?.length && context.task !== undefined) {
        if (!taskTokens || taskTokens.size === 0) return false;
        if (!proposal.scope.domainTokens.some((tok) => taskTokens.has(tok))) return false;
      }
      return true;
    })
    .sort((a, b) => (b.promotionTier === "permanent" ? 1 : 0) - (a.promotionTier === "permanent" ? 1 : 0)
      || b.confidence - a.confidence
      || new Set(b.evidenceEpisodeIds).size - new Set(a.evidenceEpisodeIds).size
      || (b.appliedAt ?? b.createdAt).localeCompare(a.appliedAt ?? a.createdAt));
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const proposal of applied) {
    const content = proposal.improvement.content.trim();
    if (!content || seen.has(content)) continue;
    seen.add(content);
    lines.push(content);
    if (lines.length >= limit) break;
  }
  return lines;
}

export interface RsiVerificationTax {
  totalVerificationTokens: number;
  acceptedCount: number;
  permanentCount: number;
  scopedCount: number;
  rejectedCount: number;
  tokensPerAccepted: number;
  medianVerificationTokens: number;
  p90VerificationTokens: number;
  episodeTotalTokens: number;
  verificationShare: number;
}

/**
 * Calibrate held-out evaluation noise floor from recent verified/failed episode
 * outcomes (binomial standard error over checked episodes). Returns undefined
 * when fewer than 3 checked episodes exist so uncalibrated guesses never override.
 */
export function calibrateNoiseFloor(
  episodes: readonly EpisodeOutcome[],
  minFloor = 0.01,
  maxFloor = 0.25,
): number | undefined {
  const checked = episodes.filter((ep) => ep.checks.length > 0 && ep.outcome !== "INCONCLUSIVE");
  if (checked.length < 3) return undefined;
  const passes = checked.filter((ep) => ep.outcome === "VERIFIED").length;
  const p = passes / checked.length;
  const se = Math.sqrt(Math.max(0, p * (1 - p)) / checked.length);
  return Math.min(maxFloor, Math.max(minFloor, Number(se.toFixed(4))));
}

function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[idx]!;
}

/** Measure real RSI verification token tax distribution without blind fixed cutoffs. */
export function computeRsiVerificationTax(
  home: string = runtimeHome(),
  episodes?: readonly EpisodeOutcome[],
): RsiVerificationTax {
  const paths = metaPaths(home);
  const proposals = readJsonArray<ImprovementProposal>(paths.proposals);
  const applied = readJsonArray<ImprovementProposal>(paths.applied);
  const tokenSamples = proposals
    .map((p) => p.verificationTokens)
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0)
    .sort((a, b) => a - b);
  const totalVerificationTokens = proposals.reduce(
    (sum, p) => sum + (typeof p.verificationTokens === "number" && Number.isFinite(p.verificationTokens) ? p.verificationTokens : 0),
    0,
  );
  const acceptedCount = applied.length;
  const permanentCount = applied.filter((p) => p.promotionTier === "permanent").length;
  const scopedCount = acceptedCount - permanentCount;
  const rejectedCount = proposals.filter((p) => p.status === "rejected").length;
  const tokensPerAccepted = acceptedCount > 0 ? Math.round(totalVerificationTokens / acceptedCount) : 0;

  let episodeTotalTokens = 0;
  if (episodes && episodes.length > 0) {
    episodeTotalTokens = episodes.reduce(
      (sum, ep) => sum + (ep.tokens?.input ?? 0) + (ep.tokens?.output ?? 0),
      0,
    );
  } else if (existsSync(paths.episodes)) {
    try {
      const summaries = readJsonLines<EpisodeSummary>(paths.episodes);
      episodeTotalTokens = summaries.reduce(
        (sum, ep) => sum + (ep.tokens?.input ?? 0) + (ep.tokens?.output ?? 0),
        0,
      );
    } catch {
      episodeTotalTokens = 0;
    }
  }
  const verificationShare =
    episodeTotalTokens > 0
      ? Number((totalVerificationTokens / episodeTotalTokens).toFixed(4))
      : 0;

  return {
    totalVerificationTokens,
    acceptedCount,
    permanentCount,
    scopedCount,
    rejectedCount,
    tokensPerAccepted,
    medianVerificationTokens: quantile(tokenSamples, 0.5),
    p90VerificationTokens: quantile(tokenSamples, 0.9),
    episodeTotalTokens,
    verificationShare,
  };
}

/**
 * Format meta-improvement summary for telemetry.
 */
export function formatMetaImprovementSummary(home: string = runtimeHome()): string {
  const paths = metaPaths(home);
  const proposals = readJsonArray<ImprovementProposal>(paths.proposals);
  const applied = readJsonArray<ImprovementProposal>(paths.applied);
  const tax = computeRsiVerificationTax(home);

  const byStatus = new Map<string, number>();
  for (const p of proposals) {
    byStatus.set(p.status, (byStatus.get(p.status) ?? 0) + 1);
  }

  const lines = [
    `## Meta-Improvement`,
    ``,
    `- total proposals: ${proposals.length}`,
    `- applied: ${applied.length} (permanent: ${tax.permanentCount}, scoped: ${tax.scopedCount})`,
    `- verification tokens: ${tax.totalVerificationTokens} (per accepted: ${tax.tokensPerAccepted}, p50: ${tax.medianVerificationTokens}, p90: ${tax.p90VerificationTokens})`,
  ];

  for (const [status, count] of byStatus) {
    lines.push(`  - ${status}: ${count}`);
  }

  return lines.join("\n");
}
