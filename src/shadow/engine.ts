// Shadow Universe Orchestrator.
//
// ShadowUniverse: takes shadow specs, spawns K shadows in parallel,
// manages the budget, applies divergence kills, writes findings to the regret ledger,
// and produces the prior feed.

import { randomUUID } from "node:crypto";
import type {
  ShadowBudget,
  ShadowReport,
  ShadowSpec,
  ShadowSettings,
  ShadowDomain,
  SpawnInput,
  RegretEntry,
} from "./types.ts";
import { DOMAIN_BASE_RATES } from "./types.ts";
import { forgeShadowSandbox, constructCounterfactual, cleanupShadowTemp } from "./world-forge.ts";
import { runOracle, type OracleDeps } from "./oracle.ts";
import { divergenceConfidence, explorationReward } from "./divergence.ts";
import { appendRegret } from "./regret-ledger.ts";
import { cheapestModelForProvider, resolveProviderConfig, createProviderChain } from "../provider/index.ts";
import type { ToolCall } from "../types/core.ts";

/** ShadowUniverse instance, one per entrypoint (singleton). */
export class ShadowUniverse {
  readonly budget: ShadowBudget;
  private readonly deps: OracleDeps;
  private readonly settings: ShadowSettings;
  private sessionId: string;
  /** Model shadows actually run on: explicit setting, else the active
   *  provider's cheapest tier, else the main model. Keeps shadow cost low. */
  private readonly shadowModel: string;
  /** Provider matching shadowModel, so a free model routes to its own
   *  endpoint even when the main agent runs on a different provider. */
  private readonly shadowProvider: OracleDeps["provider"];
  /** Turns each shadow oracle may take. Weaker/free models need more than the
   *  default 6 to Read+Grep+synthesise; SVELKA_SHADOW_MAX_TURNS raises it. */
  private readonly shadowMaxTurns: number;
  private _totalSpawned = 0;
  private _activeCount = 0;
  private _knownPaths: string[][] = [];
  /** The main agent's real high-stake decision sequence, so divergence scores a
   *  shadow against what reality actually did instead of an empty path. */
  private _realityPath: string[] = [];
  /** Shadows awaiting a deferred re-score against the decisions that actually
   *  unfolded after they were spawned (each accumulates its own forward path, so
   *  it survives _realityPath truncation). */
  private _pending: Array<{ report: ShadowReport; domain: ShadowDomain; forward: string[] }> = [];

  constructor(
    deps: OracleDeps,
    settings: ShadowSettings,
    sessionId: string,
  ) {
    this.deps = deps;
    this.settings = settings;
    this.sessionId = sessionId;
    // SVELKA_SHADOW_MODEL lets shadows run on a free model (e.g. an OpenRouter
    // ":free" route) so counterfactuals don't burn paid credits — the 402
    // "insufficient credits" failures that left 95% of the regret ledger empty.
    this.shadowModel =
      process.env.SVELKA_SHADOW_MODEL ??
      settings.model ??
      cheapestModelForProvider(deps.provider.type) ??
      deps.model;
    // Build a provider that matches shadowModel (its own endpoint/keys). Fall
    // back to the main provider if that fails, so shadow never hard-breaks.
    let sp: OracleDeps["provider"];
    try {
      sp = createProviderChain(resolveProviderConfig(this.shadowModel));
    } catch {
      sp = deps.provider;
    }
    this.shadowProvider = sp;
    this.shadowMaxTurns = Math.max(1, Number(process.env.SVELKA_SHADOW_MAX_TURNS) || 6);
    this.budget = {
      maxShadows: settings.maxShadows,
      maxTotalShadows: settings.maxTotalShadows,
      maxTokensPerShadow: settings.maxTokensPerShadow,
      maxMsPerShadow: settings.maxMsPerShadow,
      divergenceKillThreshold: settings.divergenceKillThreshold,
    };
  }

  /** Total shadows spawned this session. */
  get totalSpawned(): number {
    return this._totalSpawned;
  }

  /** Currently active shadow count. */
  get activeCount(): number {
    return this._activeCount;
  }

  /** Keep ledger attribution correct when the TUI clears, compacts, or resumes. */
  setSessionId(sessionId: string): void {
    if (sessionId === this.sessionId) return;
    this.sessionId = sessionId;
    this._totalSpawned = 0;
    this._knownPaths = [];
    this._realityPath = [];
    this._pending = [];
  }

  /**
   * Spawn K shadow universes for counterfactual exploration.
   *
   * Called by:
   * - Shadow tool (explicit agent invocation)
   * - Auto-capture hook (PostToolUse)
   *
   * Returns K ShadowReports. Silently handles errors per shadow.
   */
  async spawn(input: SpawnInput): Promise<ShadowReport[]> {
    if (!this.settings.enabled) {
      return [{
        shadowId: "disabled",
        counterfactual: { description: "", domain: input.domain, originalDecision: "", alternativeScenario: "", context: {} },
        finding: "Shadow engine is disabled (settings.shadow.enabled = false).",
        confidence: 0,
        explorationReward: 0,
        tokensUsed: 0,
        killed: true,
        killReason: "shadow engine disabled",
        divergencePath: [],
      }];
    }

    // Pin attribution for this spawn. A TUI /clear or /resume may switch the
    // active session while these asynchronous shadows are still running.
    const ledgerSessionId = this.sessionId;

    // Budget check: session cap
    if (this._totalSpawned >= this.budget.maxTotalShadows) {
      return [];
    }

    const k = Math.min(
      input.maxShadows ?? 3,
      this.budget.maxShadows - this._activeCount,
      this.budget.maxTotalShadows - this._totalSpawned,
      input.counterfactuals.length,
    );

    if (k <= 0) return [];

    const parentCall = input.parentToolCall ?? {
      id: `shadow_${randomUUID()}`,
      name: "Shadow",
      input: { domain: input.domain, counterfactuals: input.counterfactuals },
    };

    this._realityPath.push(parentCall.name);
    if (this._realityPath.length > 50) this._realityPath = this._realityPath.slice(-50);

    // This real decision is now part of the forward path for every shadow still
    // pending a re-score; re-score the ones that have seen enough of the future.
    for (const p of this._pending) p.forward.push(parentCall.name);
    this._rescorePending(ledgerSessionId, false);

    // Build shadow specs
    const specs: ShadowSpec[] = [];
    for (let i = 0; i < k; i++) {
      const cf = constructCounterfactual(input.domain, input.counterfactuals[i], parentCall);
      const shadowId = `shadow_${randomUUID().slice(0, 8)}`;
      const sandbox = forgeShadowSandbox(
        this.deps.baseCtx.cwd,
        shadowId,
        this.deps.baseCtx.sandbox ?? null,
      );

      specs.push({
        id: shadowId,
        parentToolCall: parentCall,
        counterfactual: cf,
        sandbox,
      });
    }

    // Enforce max concurrent
    if (specs.length + this._activeCount > this.budget.maxShadows) {
      specs.length = Math.max(0, this.budget.maxShadows - this._activeCount);
    }

    // Run oracles in parallel with per-shadow timeout
    const promises = specs.map((spec) => {
      const signal = AbortSignal.timeout(this.budget.maxMsPerShadow);
      return this._runOneOracle(spec, signal);
    });

    this._activeCount += promises.length;
    this._totalSpawned += promises.length;

    const results = await Promise.allSettled(promises);
    this._activeCount -= promises.length;

    // Collect reports
    const reports: ShadowReport[] = [];
    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      if (result.status === "fulfilled") {
        reports.push(result.value);
      } else {
        // Shadow crashed, still record
        const spec = specs[i];
        reports.push({
          shadowId: spec.id,
          counterfactual: spec.counterfactual,
          finding: `Shadow crashed: ${result.reason}`,
          confidence: 0,
          explorationReward: 0,
          tokensUsed: 0,
          killed: true,
          killReason: `crash: ${result.reason}`,
          divergencePath: [],
        });
      }
    }

    // Track paths for future exploration reward
    for (const r of reports) {
      if (r.divergencePath.length > 0) {
        this._knownPaths.push(r.divergencePath);
      }
    }

    // Write to regret ledger
    for (const report of reports) {
      this._appendToLedger(report, ledgerSessionId);
    }

    // Queue completed shadows for a deferred re-score once reality unfolds past
    // them. Infra failures and empty-path kills carry no path to compare later.
    for (const report of reports) {
      if (!report.killed && report.divergencePath.length > 0) {
        this._pending.push({ report, domain: report.counterfactual.domain, forward: [] });
      }
    }
    if (this._pending.length > 50) this._pending = this._pending.slice(-50);

    // Cleanup temp dirs
    for (const spec of specs) {
      cleanupShadowTemp(spec.id);
    }

    return reports;
  }

  /**
   * Get prior feed for a tool call, synthesized regret data.
   * Used by the PostToolUse hook's additionalContext injection.
   */
  async getPriorsForCall(
    toolCall: ToolCall,
    maxTokens: number = 500,
  ): Promise<string> {
    const { synthesizePriors } = await import("./prior-feed.ts");
    return synthesizePriors(
      this.sessionId,
      toolCall,
      maxTokens,
    );
  }

  /**
   * Force kill all active shadows.
   */
  shutdown(): void {
    // Active shadows are tracked via AbortSignal, the signals time out.
    // No explicit kill needed since they're all Promise.allSettled'd.
    // For future: track AbortControllers to force-kill.
    // Flush any shadow still awaiting a re-score against whatever future unfolded.
    this._rescorePending(this.sessionId, true);
  }

  /** Re-score pending shadows against the decision path that actually unfolded
   *  after they were spawned, and append the corrected confidence to the ledger
   *  (append-only: the original entry stays, the correction supersedes it). With
   *  flush=true every pending is scored regardless of how short its forward path
   *  is; otherwise only those that have seen RESCORE_AFTER real decisions. */
  private _rescorePending(sessionId: string, flush: boolean): void {
    const RESCORE_AFTER = 3;
    const keep: typeof this._pending = [];
    for (const p of this._pending) {
      if (!flush && p.forward.length < RESCORE_AFTER) {
        keep.push(p);
        continue;
      }
      if (p.forward.length === 0) continue;
      const conf = divergenceConfidence(p.report.divergencePath, p.forward, p.domain);
      this._appendToLedger(
        {
          ...p.report,
          confidence: conf,
          killed: conf < this.budget.divergenceKillThreshold,
          killReason: conf < this.budget.divergenceKillThreshold ? "low confidence (rescored)" : undefined,
        },
        sessionId,
        p.report.shadowId,
      );
    }
    this._pending = keep;
  }

  // ---------------------------------------------------------------------------
  // Private
  // ---------------------------------------------------------------------------

  private async _runOneOracle(
    spec: ShadowSpec,
    signal: AbortSignal,
  ): Promise<ShadowReport> {
    try {
      const finding = await runOracle(spec, {
        ...this.deps,
        provider: this.shadowProvider,
        model: this.shadowModel,
        maxTokens: this.budget.maxTokensPerShadow,
        maxTurns: this.shadowMaxTurns,
        signal,
      });

      const text =
        finding.text !== ""
          ? finding.text
          : finding.errored
            ? finding.errorMsg
            : "(no output)";

      // Provider/balance failures must surface as themselves, not as a fake
      // "low confidence" divergence kill. Conf=0 + killed so priors filter them.
      if (finding.errored) {
        return {
          shadowId: spec.id,
          counterfactual: spec.counterfactual,
          finding: text,
          confidence: 0,
          explorationReward: 0,
          tokensUsed: finding.tokensUsed,
          killed: true,
          killReason: classifyOracleFailure(text, signal.aborted),
          divergencePath: finding.path,
        };
      }

      if (signal.aborted) {
        return {
          shadowId: spec.id,
          counterfactual: spec.counterfactual,
          finding: text,
          confidence: 0,
          explorationReward: 0,
          tokensUsed: finding.tokensUsed,
          killed: true,
          killReason: "timeout",
          divergencePath: finding.path,
        };
      }

      // Score the shadow against the main agent's real decision path. Early in a
      // session that path may still be short; floor a completed oracle at the
      // domain prior so it is not discarded before reality accumulates.
      const conf = divergenceConfidence(
        finding.path,
        this._realityPath,
        spec.counterfactual.domain,
      );
      const domainPrior =
        DOMAIN_BASE_RATES[spec.counterfactual.domain] ?? 0.3;
      const coldStartConf =
        finding.path.length === 0
          ? domainPrior
          : Math.max(conf, domainPrior * 0.85);

      const reward = explorationReward(finding.path, this._knownPaths);
      const killed = coldStartConf < this.budget.divergenceKillThreshold;

      return {
        shadowId: spec.id,
        counterfactual: spec.counterfactual,
        finding: text,
        confidence: coldStartConf,
        explorationReward: reward,
        tokensUsed: finding.tokensUsed,
        killed,
        killReason: killed ? "low confidence" : undefined,
        divergencePath: finding.path,
      };
    } catch (err) {
      return {
        shadowId: spec.id,
        counterfactual: spec.counterfactual,
        finding: `Oracle execution failed: ${err}`,
        confidence: 0,
        explorationReward: 0,
        tokensUsed: 0,
        killed: true,
        killReason: `exception: ${err}`,
        divergencePath: [],
      };
    }
  }

  private _appendToLedger(report: ShadowReport, sessionId: string, rescoreOf?: string): void {
    try {
      const parent = report.counterfactual.context?.parentToolCall as
        | { name?: string; input?: unknown }
        | undefined;
      const rawInput =
        parent?.input ??
        report.counterfactual.context?.toolInput ??
        report.counterfactual.context;
      const input: Record<string, unknown> =
        rawInput !== null &&
        typeof rawInput === "object" &&
        !Array.isArray(rawInput)
          ? (rawInput as Record<string, unknown>)
          : {};
      const entry: RegretEntry = {
        timestamp: new Date().toISOString(),
        sessionId,
        shadowId: report.shadowId,
        domain: report.counterfactual.domain,
        parentToolCall: {
          name:
            typeof parent?.name === "string"
              ? parent.name
              : (report.counterfactual.context?.toolName as string) ?? "Shadow",
          input,
        },
        counterfactual: report.counterfactual,
        finding: report.finding,
        confidence: report.confidence,
        explorationReward: report.explorationReward,
        tokensUsed: report.tokensUsed,
        killed: report.killed,
        killReason: report.killReason,
        divergencePath: report.divergencePath,
        ...(rescoreOf ? { rescoreOf } : {}),
      };
      appendRegret(entry);
    } catch {
      // Ledger write failure must not kill the spawn
    }
  }
}

/**
 * Map oracle error text to a precise kill reason so balance/provider failures
 * are not mislabeled as divergence "low confidence".
 */
export function classifyOracleFailure(
  text: string,
  aborted: boolean,
): string {
  if (aborted) return "timeout";
  const t = text.toLowerCase();
  if (
    t.includes("402") ||
    t.includes("insufficient credits") ||
    t.includes("insufficient_quota") ||
    t.includes("billing") ||
    t.includes("payment required")
  ) {
    return "insufficient_credits";
  }
  if (
    t.includes("401") ||
    t.includes("unauthorized") ||
    t.includes("invalid api key") ||
    t.includes("authentication")
  ) {
    return "auth_error";
  }
  if (t.includes("429") || t.includes("rate limit") || t.includes("too many requests")) {
    return "rate_limit";
  }
  if (t.includes("timeout") || t.includes("timed out") || t.includes("deadline")) {
    return "timeout";
  }
  // Generic provider/sub-agent failure (still not "low confidence").
  const oneLine = text.replace(/\s+/g, " ").trim().slice(0, 160);
  return oneLine ? `provider_error: ${oneLine}` : "provider_error";
}

/** Factory: create ShadowUniverse from settings. */
export function createShadowUniverse(
  deps: OracleDeps,
  settings: Partial<ShadowSettings> | undefined,
  sessionId: string,
): ShadowUniverse | null {
  const merged: ShadowSettings = {
    enabled: settings?.enabled ?? true,
    autoCapture: settings?.autoCapture ?? false,
    maxShadows: settings?.maxShadows ?? 5,
    maxTotalShadows: settings?.maxTotalShadows ?? 50,
    maxTokensPerShadow: settings?.maxTokensPerShadow ?? 8000,
    maxMsPerShadow: settings?.maxMsPerShadow ?? 30_000,
    divergenceKillThreshold: settings?.divergenceKillThreshold ?? 0.15,
    model: settings?.model,
  };

  if (!merged.enabled) return null;

  return new ShadowUniverse(deps, merged, sessionId);
}
