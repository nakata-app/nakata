import { CorrectionCompiler } from "./compiler.ts";
import { adaptiveCandidateToEvidence, isMeaningfulTasteTurn, parseAdaptiveTasteCandidates, type AdaptiveTasteCandidate, type AdaptiveTasteSource } from "./adaptive.ts";
import { adaptiveDiagnostics, type AdaptiveDiagnostics } from "./adaptive-diagnostics.ts";
import { withAdaptiveInferenceSignal } from "./adaptive-inference-signal.ts";
import { sanitizeAdaptiveLearnerText } from "./adaptive-sanitization.ts";
import { adaptiveLearningEnabled } from "./adaptive-settings.ts";
import type { CorrectionStoreOptions, ObserveResult } from "./types.ts";

const MAX_LIVE_TASTE_INPUT_CHARS = 128_000;

export interface AdaptiveTasteModel {
  infer(input: { source: AdaptiveTasteSource; text: string; projectId?: string; signal?: AbortSignal }): Promise<unknown>;
}
export interface AdaptiveTasteRuntimeOptions extends CorrectionStoreOptions {
  model: AdaptiveTasteModel; timeoutMs?: number; enabled?: boolean; diagnostics?: AdaptiveDiagnostics;
}
export interface AdaptiveTasteRuntimeResult { triggered: boolean; candidates: AdaptiveTasteCandidate[]; observations: ObserveResult[]; error?: string }

const HAS_NON_WHITESPACE = /\S/;

export async function learnFromCompletedTurn(options: AdaptiveTasteRuntimeOptions, input: { sessionId: string; projectId?: string; text: string; signal?: AbortSignal }): Promise<AdaptiveTasteRuntimeResult> {
  // Adaptive learning is advisory; an oversized foreground prompt must never
  // make the completed user turn pay an unbounded sanitization/lowercasing cost.
  // Fail closed instead of raw-slicing before sanitization, which could detach a
  // secret value from the credential label that makes it recognizable. The
  // persisted opt-out is also a provider-call boundary for direct runtime users,
  // not only for the higher-level production wrapper.
  if (options.enabled === false || !adaptiveLearningEnabled(options.home) || input.text.length > MAX_LIVE_TASTE_INPUT_CHARS || !isMeaningfulTasteTurn(input.text)) {
    return { triggered: false, candidates: [], observations: [] };
  }
  const learnerText = sanitizeAdaptiveLearnerText(input.text).slice(-12_000);
  if (!HAS_NON_WHITESPACE.test(learnerText)) return { triggered: false, candidates: [], observations: [] };
  const diagnostics = options.diagnostics ?? adaptiveDiagnostics;
  diagnostics.record({ kind: "learner_triggered", source: "live_conversation" });
  try {
    const raw = await withAdaptiveInferenceSignal(input.signal, options.timeoutMs, (signal) => options.model.infer({
      source: "live_conversation",
      text: learnerText,
      projectId: input.projectId,
      signal,
    }));
    input.signal?.throwIfAborted();
    // A concurrent /taste adaptive off may land while inference is in flight.
    // The already-issued provider request cannot be undone, but once the opt-out
    // is observable this result must not create new adaptive evidence.
    if (!adaptiveLearningEnabled(options.home)) throw new Error("adaptive learning disabled");
    const candidates = parseAdaptiveTasteCandidates(raw)
      .filter((candidate) => candidate.source === "live_conversation")
      .flatMap<AdaptiveTasteCandidate>((candidate) => {
        if (candidate.scope === "project") return input.projectId ? [{ ...candidate, projectId: input.projectId }] : [];
        return [{ ...candidate, projectId: undefined }];
      });
    diagnostics.record({ kind: "candidates_proposed", source: "live_conversation", count: candidates.length });
    const observations: ObserveResult[] = [];
    if (candidates.length > 0) {
      const compiler = new CorrectionCompiler(options);
      for (const candidate of candidates) {
        input.signal?.throwIfAborted();
        if (!adaptiveLearningEnabled(options.home)) throw new Error("adaptive learning disabled");
        try { observations.push(compiler.observe(adaptiveCandidateToEvidence(candidate, input.sessionId))); } catch { /* unsafe or malformed evidence is intentionally dropped */ }
      }
    }
    diagnostics.record({ kind: "source_processed", source: "live_conversation", count: observations.length });
    return { triggered: true, candidates, observations };
  } catch (error) {
    diagnostics.record({ kind: "learner_failure", source: "live_conversation" });
    return { triggered: true, candidates: [], observations: [], error: error instanceof Error ? error.message : "adaptive learner failed" };
  }
}
