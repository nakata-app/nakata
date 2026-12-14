import { CorrectionCompiler, CorrectionInputError } from "./compiler.ts";
import { adaptiveCandidateToEvidence, parseAdaptiveTasteCandidates } from "./adaptive.ts";
import { adaptiveDiagnostics, type AdaptiveDiagnostics } from "./adaptive-diagnostics.ts";
import { withAdaptiveInferenceSignal } from "./adaptive-inference-signal.ts";
import { adaptiveLearningEnabled } from "./adaptive-settings.ts";
import { buildSessionLearningBatch, markSessionLearningBatch, type SessionLearningInput } from "./session-learning.ts";
import type { AdaptiveTasteModel } from "./adaptive-runtime.ts";
import type { CorrectionStoreOptions } from "./types.ts";

export async function learnFromSessions(
 options: CorrectionStoreOptions & { model: AdaptiveTasteModel; diagnostics?: AdaptiveDiagnostics; timeoutMs?: number },
 input: { identity: string; sessionId: string; projectId?: string; sessions: SessionLearningInput[]; signal?: AbortSignal },
) {
 if (!adaptiveLearningEnabled(options.home)) return { processed: false, candidates: 0 };
 const diagnostics = options.diagnostics ?? adaptiveDiagnostics;
 let diagnosticSource = input.sessions[0]?.source ?? "historical_session";
 try {
  // Cursor reads are local metadata I/O and can fail independently of provider
  // inference (corruption, redirected paths, lock contention). Keep batch
  // preparation inside the advisory failure boundary so direct runtime callers
  // never observe those failures as rejected promises.
  const batch = buildSessionLearningBatch(input.identity, input.sessions, options.home);
  if (!batch) return { processed: false, candidates: 0 };
  diagnosticSource = batch.source;
  diagnostics.record({ kind: "learner_triggered", source: batch.source });
  const raw = await withAdaptiveInferenceSignal(input.signal, options.timeoutMs, (signal) => options.model.infer({ source: batch.source, text: batch.text, projectId: input.projectId, signal }));
  input.signal?.throwIfAborted();
  // A concurrent /taste adaptive off is a persistence boundary. It may arrive
  // while the provider call is in flight; once visible, do not write evidence or
  // processing cursors for that result.
  if (!adaptiveLearningEnabled(options.home)) throw new Error("adaptive learning disabled");
  if (!Array.isArray(raw)) throw new Error("adaptive session learner returned non-array output");
  const parsed = parseAdaptiveTasteCandidates(raw);
  if (parsed.length !== raw.length) throw new Error("adaptive session learner returned malformed candidates");
  if (parsed.some((candidate) => candidate.source !== batch.source)) throw new Error("adaptive session learner returned wrong-source candidates");
  if (!input.projectId && parsed.some((candidate) => candidate.scope === "project")) {
   throw new Error("adaptive session learner returned project-scoped candidate without project context");
  }
  const candidates = parsed.map((candidate) => candidate.scope === "project"
   ? { ...candidate, projectId: input.projectId! }
   : { ...candidate, projectId: undefined });
  diagnostics.record({ kind: "candidates_proposed", source: batch.source, count: candidates.length });
  const compiler = new CorrectionCompiler(options); let stored = 0;
  const evidenceSessionId = `adaptive:${batch.source}:${batch.cursor}`;
  for (const candidate of candidates) {
   input.signal?.throwIfAborted();
   if (!adaptiveLearningEnabled(options.home)) throw new Error("adaptive learning disabled");
   try { compiler.observe({ ...adaptiveCandidateToEvidence(candidate, evidenceSessionId), source: batch.source }); stored++; }
   catch (error) { if (error instanceof CorrectionInputError) continue; throw error; }
  }
  input.signal?.throwIfAborted();
  if (!adaptiveLearningEnabled(options.home)) throw new Error("adaptive learning disabled");
  markSessionLearningBatch(input.identity, batch, options.home);
  diagnostics.record({ kind: "source_processed", source: batch.source, count: stored });
  diagnostics.record({ kind: "processing_cursor", source: batch.source, cursor: batch.cursor });
  return { processed: true, candidates: stored, cursor: batch.cursor };
 } catch (error) {
  diagnostics.record({ kind: "learner_failure", source: diagnosticSource });
  return { processed: false, candidates: 0, error: error instanceof Error ? error.message : "session learning failed" };
 }
}
