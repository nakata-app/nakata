// Failure Memory + Guardrail Auto-Write.
//
// Design (from IITBGoutam/self-improving-agent-harness):
//   1. RECORD: every failure is recorded with root cause, context, and outcome
//   2. PATTERN: detect recurring failure patterns across episodes
//   3. GUARDRAIL: auto-generate guardrails from patterns
//   4. VERIFY: keep generated guardrails inactive for prompt use until evidence accumulates
//   5. EXPOSE: verified guardrails become eligible for a caller-controlled prompt injection
//
// Store layout (~/.svelka/failure-memory/):
//   failures.jsonl     — append-only failure log
//   patterns.json      — detected patterns (mutable, latest state)
//   guardrails.json    — auto-generated guardrails (mutable)
//   guardrail-log.jsonl — every guardrail add/remove/reject, append-only
//
// This module is a PURE STATE LAYER: it never calls the model.

import {
  existsSync,
  mkdirSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { runtimeHome } from "../profile/runtime.ts";
import type { EpisodeOutcome, } from "../evolution/types.ts";
import { atomicWriteFile } from "../utils/atomic-write.ts";
import { withDirLock } from "../utils/dir-lock.ts";
import { assertNoSymlinkAncestors } from "../utils/private-path.ts";
import { resolveNakataStateDir } from "../utils/nakata-state-dir.ts";

// ── Types ────────────────────────────────────────────────────────────────────

export type FailureSeverity = "low" | "medium" | "high" | "critical";

export interface FailureRecord {
  id: string;
  timestamp: string;
  episodeId: string;
  sessionId: string;
  /** Classified failure type. */
  failureType:
    | "hallucination"
    | "wrong_tool"
    | "incomplete"
    | "regression"
    | "permission"
    | "provider_error"
    | "other";
  /** Root cause analysis (structural, not LLM-generated). */
  rootCause: string;
  /** What the agent was trying to do. */
  intent: string;
  /** Tools that were involved. */
  tools: string[];
  /** Checks that failed. */
  failedChecks: string[];
  /** Severity assessment. */
  severity: FailureSeverity;
  /** Whether this was auto-repaired. */
  autoRepaired: boolean;
  /** Whether a guardrail was generated for this failure. */
  guardrailGenerated: boolean;
  /** Reference to the generated guardrail, if any. */
  guardrailId?: string;
}

export interface FailurePattern {
  id: string;
  /** Number of occurrences. */
  count: number;
  /** The recurring failure type. */
  failureType: FailureRecord["failureType"];
  /** Common root cause across occurrences. */
  rootCause: string;
  /** Common tools involved. */
  commonTools: string[];
  /** Common failed checks. */
  commonChecks: string[];
  /** When first seen. */
  firstSeen: string;
  /** When last seen. */
  lastSeen: string;
  /** Whether this pattern has a guardrail. */
  hasGuardrail: boolean;
  /** Guardrail id, if generated. */
  guardrailId?: string;
}

export interface Guardrail {
  id: string;
  /** When created. */
  createdAt: string;
  /** The pattern that generated this guardrail. */
  patternId: string;
  /** The guardrail text (what to do / avoid). */
  text: string;
  /** Category for SVELKA.md section placement. */
  category: "tool_usage" | "claim_verification" | "error_handling" | "scope" | "other";
  /** Whether this guardrail is active. */
  active: boolean;
  /** Regression evidence: episodes where this guardrail prevented recurrence. */
  evidenceCount: number;
  /** Last time this guardrail was triggered. */
  lastTriggeredAt: string | null;
  /** Whether this guardrail has been verified (regression test passed). */
  verified: boolean;
  /** Exact evidence deduplication survives eviction from the bounded audit log. */
  evidenceEpisodeIds?: string[];
}

export interface MemoryPaths {
  root: string;
  failures: string;
  patterns: string;
  guardrails: string;
  guardrailLog: string;
}

// ── Paths ────────────────────────────────────────────────────────────────────

function memoryPaths(home: string = runtimeHome()): MemoryPaths {
  const root = join(resolveNakataStateDir(home), "failure-memory");
  return {
    root,
    failures: join(root, "failures.jsonl"),
    patterns: join(root, "patterns.json"),
    guardrails: join(root, "guardrails.json"),
    guardrailLog: join(root, "guardrail-log.jsonl"),
  };
}

const FAILURE_MEMORY_LABEL = "failure-memory store";

function ensurePaths(paths: MemoryPaths): void {
  assertNoSymlinkAncestors(paths.root, FAILURE_MEMORY_LABEL);
  mkdirSync(paths.root, { recursive: true, mode: 0o700 });
  assertNoSymlinkAncestors(paths.root, FAILURE_MEMORY_LABEL);
}

function readJsonArray<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  assertNoSymlinkAncestors(path, FAILURE_MEMORY_LABEL);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`${FAILURE_MEMORY_LABEL} is corrupt: ${path}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`${FAILURE_MEMORY_LABEL} expected an array: ${path}`);
  }
  return parsed as T[];
}

/** JSONL reader for bounded failure history and guardrail evidence. */
function readJsonLines<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  assertNoSymlinkAncestors(path, FAILURE_MEMORY_LABEL);
  const content = readFileSync(path, "utf8").trim();
  if (!content) return [];
  try {
    return content.split("\n").map((line) => JSON.parse(line) as T);
  } catch {
    throw new Error(`${FAILURE_MEMORY_LABEL} JSONL is corrupt: ${path}`);
  }
}

function writeJsonArray<T>(path: string, data: T[]): void {
  assertNoSymlinkAncestors(path, FAILURE_MEMORY_LABEL);
  atomicWriteFile(path, JSON.stringify(data, null, 2) + "\n");
}

/** Append with atomic rolling retention and fail-closed JSONL parsing. */
function appendGuardrailLog(path: string, value: unknown, previous?: unknown[]): void {
  const entries = previous ?? readJsonLines<unknown>(path);
  assertNoSymlinkAncestors(path, FAILURE_MEMORY_LABEL);
  atomicWriteFile(
    path,
    [...entries, value].slice(-GUARDRAIL_LOG_WINDOW).map((e) => JSON.stringify(e)).join("\n") + "\n",
  );
}

function withMemoryLock<T>(home: string, callback: (paths: MemoryPaths) => T): T {
  const paths = memoryPaths(home);
  ensurePaths(paths);
  const lock = join(paths.root, ".store.lock");
  assertNoSymlinkAncestors(lock, FAILURE_MEMORY_LABEL);
  return withDirLock(lock, () => callback(paths));
}

/**
 * Upper bound on the append-only failure log. Every recordFailure re-reads the
 * whole file for idempotency, so an unbounded log degrades to O(n) work per
 * failure over a long-lived machine. Keep only the most recent window (same
 * sliding-window approach as meta-improvement's episode log) so the read stays
 * bounded. env override: SVELKA_FAILURE_MEMORY_WINDOW.
 */
const FAILURE_MEMORY_WINDOW = ((): number => {
  const raw = Number(process.env.SVELKA_FAILURE_MEMORY_WINDOW);
  return Number.isFinite(raw) && raw >= 100 ? raw : 500;
})();

const GUARDRAIL_LOG_WINDOW = FAILURE_MEMORY_WINDOW * 2;

function canonicalNames(names: readonly string[]): string[] {
  return [...new Set(names)].sort();
}

// ── Failure Recording ────────────────────────────────────────────────────────

/**
 * Classify a failed episode into a failure type.
 */
export function classifyFailureType(
  episode: EpisodeOutcome,
): FailureRecord["failureType"] {
  const failedTools = episode.toolTrace.filter((t) => t.isError).map((t) => t.name);

  if (failedTools.some((t) => t === "Edit" || t === "Write")) return "wrong_tool";

  const stopReason = episode.stopReason.toLowerCase();
  // Only explicit provider/permission stops without tool errors override
  // pre-mutation incompleteness; historical bash-error episodes stay incomplete.
  if (failedTools.length === 0) {
    const providerMarkers = [
      "429", "503", "529", "rate limit", "quota", "overloaded",
      "model şu anda dolu", "stream stalled", "hung connection",
    ];
    if (providerMarkers.some((marker) => stopReason.includes(marker))) return "provider_error";
    if (["permission", "denied", "forbidden", "unauthorized"]
      .some((marker) => stopReason.includes(marker))) return "permission";
    if (episode.mutations.length > 0 && episode.checks.some((c) => c.status === "failed")) {
      return "regression";
    }
  }

  if (episode.mutations.length === 0) return "incomplete";
  if (failedTools.length > 0) return "wrong_tool";
  return "other";
}

/**
 * Assess failure severity based on structural signals.
 */
export function assessSeverity(
  episode: EpisodeOutcome,
  failureType: FailureRecord["failureType"],
): FailureSeverity {
  // Critical: regression (check that passed before now fails)
  if (failureType === "regression") return "critical";

  // High: hallucination (tool returned unexpected result)
  if (failureType === "hallucination") return "high";

  // Medium: wrong tool, incomplete
  if (failureType === "wrong_tool" || failureType === "incomplete") return "medium";

  // Low: provider errors, permission issues
  return "low";
}

/**
 * Record a failure. Appends to failures.jsonl. Idempotent (same episodeId
 * is recorded only once).
 */
export function recordFailure(options: {
  home?: string;
  episode: EpisodeOutcome;
  autoRepaired?: boolean;
}): FailureRecord | null {
  if (options.episode.outcome === "VERIFIED" || options.episode.outcome === "INCONCLUSIVE") {
    return null;
  }

  const home = options.home ?? runtimeHome();
  return withMemoryLock(home, (paths) => {
    // Idempotency and the bounded rewrite are one critical section so two
    // concurrent failed turns cannot both admit the same episode or lose one
    // another's record.
    const existing = readJsonLines<FailureRecord>(paths.failures);
    if (existing.some((r) => r.episodeId === options.episode.episodeId)) {
      return null;
    }

    const failureType = classifyFailureType(options.episode);
    const severity = assessSeverity(options.episode, failureType);
    const record: FailureRecord = {
      id: `failure-${options.episode.episodeId.slice(0, 12)}`,
      timestamp: new Date().toISOString(),
      episodeId: options.episode.episodeId,
      sessionId: options.episode.sessionId,
      failureType,
      rootCause: extractRootCause(options.episode, failureType),
      intent: inferIntent(options.episode),
      tools: canonicalNames(
        options.episode.toolTrace.filter((t) => t.isError).map((t) => t.name),
      ),
      failedChecks: canonicalNames(
        options.episode.checks.filter((c) => c.status === "failed").map((c) => c.name),
      ),
      severity,
      autoRepaired: options.autoRepaired ?? false,
      guardrailGenerated: false,
    };

    const next = [...existing, record].slice(-FAILURE_MEMORY_WINDOW);
    atomicWriteFile(
      paths.failures,
      next.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
    );
    return record;
  });
}

/**
 * Extract root cause from episode structural signals (LLM-free).
 */
function extractRootCause(
  episode: EpisodeOutcome,
  failureType: FailureRecord["failureType"],
): string {
  switch (failureType) {
    case "wrong_tool": {
      const failedTools = canonicalNames(
        episode.toolTrace.filter((t) => t.isError).map((t) => t.name),
      );
      return `Tool execution failed: ${failedTools.join(", ")}`;
    }
    case "incomplete":
      return "No workspace mutations produced — task not completed";
    case "regression": {
      const failedChecks = canonicalNames(
        episode.checks.filter((c) => c.status === "failed").map((c) => c.name),
      );
      return "Verification check failed after mutation: " + failedChecks.join(", ");
    }
    case "provider_error":
      return `Provider error: ${episode.stopReason}`;
    case "permission":
      return "Permission denied by security gate";
    default:
      return episode.stopReason || "Unknown failure";
    }
  }

/**
 * Infer what the agent was trying to do from mutation paths (LLM-free).
 */
function inferIntent(episode: EpisodeOutcome): string {
  if (episode.mutations.length === 0) return "Unknown (no mutations)";
  const paths = episode.mutations.map((m) => m.path);
  return `Modify: ${paths.join(", ")}`;
}

// ── Pattern Detection ────────────────────────────────────────────────────────

/**
 * Detect recurring failure patterns from the failure log.
 * A "pattern" is a failure type that occurs >= MIN_PATTERN_COUNT times
 * with the same root cause signature.
 */
const MIN_PATTERN_COUNT = 3;

function detectPatternsUnlocked(paths: MemoryPaths): FailurePattern[] {
  const failures = readJsonLines<FailureRecord>(paths.failures);
  if (failures.length === 0) return [];

  // Snapshot historical ordinal identities before rewriting patterns.json.
  const previousPatterns = readJsonArray<FailurePattern>(paths.patterns);
  const previousById = new Map(previousPatterns.map((p) => [p.id, p]));
  const guardrails = readJsonArray<Guardrail>(paths.guardrails);

  const byType = new Map<FailureRecord["failureType"], FailureRecord[]>();
  for (const f of failures) {
    const existing = byType.get(f.failureType) ?? [];
    existing.push(f);
    byType.set(f.failureType, existing);
  }

  const patterns: FailurePattern[] = [];
  for (const [failureType, records] of byType) {
    if (records.length < MIN_PATTERN_COUNT) continue;

    const byTools = new Map<string, FailureRecord[]>();
    for (const r of records) {
      // Canonicalize historical records too. JSON keys do not collide when
      // individual tool names contain a comma.
      const key = JSON.stringify(canonicalNames(r.tools));
      const existing = byTools.get(key) ?? [];
      existing.push(r);
      byTools.set(key, existing);
    }

    for (const [toolKey, toolRecords] of byTools) {
      if (toolRecords.length < MIN_PATTERN_COUNT) continue;

      const commonTools = JSON.parse(toolKey) as string[];
      const stableId = "pattern-" + failureType + "-" + createHash("sha256")
        .update(JSON.stringify([failureType, commonTools]))
        .digest("hex").slice(0, 24);
      // Keep old guardrail identities and evidence; do not regenerate an
      // ordinal-based guardrail when another group changes the group order.
      const oldKey = (commonTools.join(",") || "_no_tools").replace(/[^a-z0-9]/gi, "_");
      const legacyPrefix = "pattern-" + failureType + "-" + oldKey + "-";
      const guardrail = guardrails.find((g) => g.patternId === stableId)
        ?? guardrails.find((g) => {
          const previous = previousById.get(g.patternId);
          return previous?.failureType === failureType
            && JSON.stringify(canonicalNames(previous.commonTools)) === toolKey;
        })
        ?? guardrails.find((g) =>
          g.patternId.startsWith(legacyPrefix)
          && /^\d+$/.test(g.patternId.slice(legacyPrefix.length)),
        );

      const commonChecks = canonicalNames(toolRecords.flatMap((r) => r.failedChecks));
      const rootCauseCounts = new Map<string, number>();
      for (const record of toolRecords) {
        rootCauseCounts.set(record.rootCause, (rootCauseCounts.get(record.rootCause) ?? 0) + 1);
      }
      const rootCause = [...rootCauseCounts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0];

      patterns.push({
        id: guardrail?.patternId ?? stableId,
        count: toolRecords.length,
        failureType,
        rootCause,
        commonTools,
        commonChecks,
        firstSeen: toolRecords[0]!.timestamp,
        lastSeen: toolRecords[toolRecords.length - 1]!.timestamp,
        hasGuardrail: !!guardrail,
        ...(guardrail ? { guardrailId: guardrail.id } : {}),
      });
    }
  }

  writeJsonArray(paths.patterns, patterns);
  return patterns;
}
// ── Guardrail Generation ─────────────────────────────────────────────────────

/**
 * Generate a guardrail text from a failure pattern.
 * Deterministic, LLM-free: uses structural templates.
 */
function generateGuardrailText(pattern: FailurePattern): string {
  switch (pattern.failureType) {
    case "wrong_tool":
      return [
        `## Guardrail: Tool Error Pattern`,
        ``,
        `The following tools have failed ${pattern.count} times: ${pattern.commonTools.join(", ")}.`,
        `Root cause: ${pattern.rootCause}.`,
        ``,
        `**Rule:** Before using ${pattern.commonTools.join(" or ")}, verify the input format and file existence.`,
        `Read the error output carefully before retrying.`,
      ].join("\n");

    case "incomplete":
      return [
        `## Guardrail: Incomplete Work Pattern`,
        ``,
        `Task was left incomplete ${pattern.count} times.`,
        `Root cause: ${pattern.rootCause}.`,
        ``,
        `**Rule:** If no workspace mutation was produced in a turn, do not finalize.`,
        `Report progress and continue, or escalate if stuck.`,
      ].join("\n");

    case "regression":
      return [
        `## Guardrail: Regression Pattern`,
        ``,
        `A regression failure was detected ${pattern.count} times.`,
        `Root cause: ${pattern.rootCause}.`,
        ``,
        `**Rule:** Before making changes, run existing tests/checks to establish a baseline.`,
        `After changes, re-run the same checks to verify no regression.`,
      ].join("\n");

    case "permission":
      return [
        `## Guardrail: Permission Denial Pattern`,
        ``,
        `Permission was denied ${pattern.count} times.`,
        `Root cause: ${pattern.rootCause}.`,
        ``,
        `**Rule:** Check permissions before attempting restricted operations.`,
        `Use read-only alternatives when possible.`,
      ].join("\n");

    case "provider_error":
      return [
        `## Guardrail: Provider Error Pattern`,
        ``,
        `Provider errors occurred ${pattern.count} times.`,
        `Root cause: ${pattern.rootCause}.`,
        ``,
        `**Rule:** On provider error, switch model/provider or back off.`,
        `Do not blindly repeat the same request.`,
      ].join("\n");

    default:
      return [
        `## Guardrail: Failure Pattern`,
        ``,
        `A failure pattern was detected (${pattern.count} occurrences).`,
        `Root cause: ${pattern.rootCause}.`,
        ``,
        `**Rule:** Review the root cause and adjust approach accordingly.`,
      ].join("\n");
  }
}

/**
 * Auto-generate guardrails for patterns that don't have one yet.
 * Returns newly created guardrails.
 */
export function generateGuardrails(home: string = runtimeHome()): Guardrail[] {
  return withMemoryLock(home, (paths) => {
  const patterns = detectPatternsUnlocked(paths);
  const existing = readJsonArray<Guardrail>(paths.guardrails);
  const existingByPattern = new Map(existing.map((g) => [g.patternId, g]));

  const newGuardrails: Guardrail[] = [];

  for (const pattern of patterns) {
    const prior = existingByPattern.get(pattern.id);
    if (prior) {
      pattern.hasGuardrail = true;
      pattern.guardrailId = prior.id;
      continue;
    }
    if (pattern.hasGuardrail) continue;

    const text = generateGuardrailText(pattern);
    const category: Guardrail["category"] =
      pattern.failureType === "wrong_tool" ? "tool_usage" :
      pattern.failureType === "regression" ? "error_handling" :
      pattern.failureType === "incomplete" ? "scope" :
      "other";

    const guardrail: Guardrail = {
      id: `guardrail-${pattern.id}`,
      createdAt: new Date().toISOString(),
      patternId: pattern.id,
      text,
      category,
      active: true,
      evidenceCount: 0,
      lastTriggeredAt: null,
      verified: false,
    };

    newGuardrails.push(guardrail);
    existing.push(guardrail);

    // Update pattern
    pattern.hasGuardrail = true;
    pattern.guardrailId = guardrail.id;

    // Log
    appendGuardrailLog(paths.guardrailLog, {
      at: guardrail.createdAt,
      action: "create",
      guardrailId: guardrail.id,
      patternId: pattern.id,
      failureType: pattern.failureType,
    });
  }

  // Save updated guardrails and patterns
  writeJsonArray(paths.guardrails, existing);
  writeJsonArray(paths.patterns, patterns);

  return newGuardrails;
  });
}

/**
 * Record that a guardrail prevented a recurrence (regression evidence).
 */
export function recordGuardrailEvidence(options: {
  home?: string;
  guardrailId: string;
  episodeId: string;
}): void {
  const home = options.home ?? runtimeHome();
  withMemoryLock(home, (paths) => {
    const guardrails = readJsonArray<Guardrail>(paths.guardrails);
    const g = guardrails.find((entry) => entry.id === options.guardrailId);
    if (!g) return;

    // The audit tail is bounded; persist exact episode IDs in guardrails.json
    // so evicted entries cannot be accepted as fresh evidence.
    const evidenceLog = readJsonLines<{
      action?: string;
      guardrailId?: string;
      episodeId?: string;
    }>(paths.guardrailLog);
    const seen = new Set(g.evidenceEpisodeIds ?? []);
    for (const entry of evidenceLog) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new Error(FAILURE_MEMORY_LABEL + " JSONL is corrupt: " + paths.guardrailLog);
      }
      if (
        entry.action === "evidence"
        && entry.guardrailId === options.guardrailId
        && typeof entry.episodeId === "string"
      ) {
        seen.add(entry.episodeId);
      }
    }

    if (seen.has(options.episodeId)) {
      // Backfill the index from retained events on a pre-upgrade store.
      if (!g.evidenceEpisodeIds && seen.size > 0) {
        g.evidenceEpisodeIds = [...seen].sort();
        writeJsonArray(paths.guardrails, guardrails);
      }
      return;
    }

    seen.add(options.episodeId);
    g.evidenceEpisodeIds = [...seen].sort();
    g.evidenceCount++;
    g.lastTriggeredAt = new Date().toISOString();
    if (g.evidenceCount >= 3 && !g.verified) g.verified = true;
    writeJsonArray(paths.guardrails, guardrails);

    appendGuardrailLog(paths.guardrailLog, {
      at: g.lastTriggeredAt,
      action: "evidence",
      guardrailId: options.guardrailId,
      episodeId: options.episodeId,
      evidenceCount: g.evidenceCount,
    }, evidenceLog);
  });
}

/**
 * Get active, independently-evidenced guardrails that are eligible for prompt injection.
 */
export function activeGuardrailRecordsForInjection(
  home: string = runtimeHome(),
): Pick<Guardrail, "id" | "text" | "category">[] {
  const paths = memoryPaths(home);
  const guardrails = readJsonArray<Guardrail>(paths.guardrails);
  return guardrails
    .filter((g) => g.active && g.verified)
    .sort((a, b) => b.evidenceCount - a.evidenceCount
      || (b.lastTriggeredAt ?? b.createdAt).localeCompare(a.lastTriggeredAt ?? a.createdAt))
    .map(({ id, text, category }) => ({ id, text, category }));
}

/** Retain the original text-only API for callers that do not need IDs. */
export function activeGuardrailsForInjection(
  home: string = runtimeHome(),
): string[] {
  return activeGuardrailRecordsForInjection(home).map((guardrail) => guardrail.text);
}

/**
 * Format failure memory summary for telemetry.
 */
export function formatFailureMemorySummary(home: string = runtimeHome()): string {
  const paths = memoryPaths(home);
  const failures = readJsonLines<FailureRecord>(paths.failures);
  const patterns = readJsonArray<FailurePattern>(paths.patterns);
  const guardrails = readJsonArray<Guardrail>(paths.guardrails);

  const byType = new Map<string, number>();
  for (const f of failures) {
    byType.set(f.failureType, (byType.get(f.failureType) ?? 0) + 1);
  }

  const lines = [
    `## Failure Memory`,
    ``,
    `- total failures: ${failures.length}`,
    `- patterns detected: ${patterns.length}`,
    `- guardrails active: ${guardrails.filter((g) => g.active).length}`,
    `- guardrails verified: ${guardrails.filter((g) => g.verified).length}`,
    ``,
    `Failure breakdown:`,
  ];

  for (const [type, count] of [...byType.entries()].sort((a, b) => b[1] - a[1])) {
    lines.push(`  - ${type}: ${count}`);
  }

  return lines.join("\n");
}
