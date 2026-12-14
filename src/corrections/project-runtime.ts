import { CorrectionCompiler, CorrectionInputError } from "./compiler.ts";
import { adaptiveCandidateToEvidence, parseAdaptiveTasteCandidates } from "./adaptive.ts";
import { adaptiveDiagnostics, type AdaptiveDiagnostics } from "./adaptive-diagnostics.ts";
import { withAdaptiveInferenceSignal } from "./adaptive-inference-signal.ts";
import { adaptiveLearningEnabled } from "./adaptive-settings.ts";
import { buildProjectLearningBatch, markProjectLearningBatch, type ProjectHistoryCommit, type ProjectLearningOptions } from "./project-learning.ts";
import type { AdaptiveTasteModel } from "./adaptive-runtime.ts";
import type { CorrectionStoreOptions } from "./types.ts";

export async function learnFromProjectHistory(
 options: CorrectionStoreOptions & ProjectLearningOptions & { model: AdaptiveTasteModel; diagnostics?: AdaptiveDiagnostics; timeoutMs?: number },
 input: { projectId: string; sessionId: string; commits: ProjectHistoryCommit[]; signal?: AbortSignal },
) {
 if (!adaptiveLearningEnabled(options.home)) return { processed: false, candidates: 0 };
 const diagnostics = options.diagnostics ?? adaptiveDiagnostics;
 try {
  // Cursor reads are local metadata I/O and can fail independently of provider
  // inference. Batch preparation belongs inside the advisory failure boundary so
  // direct runtime callers never receive a rejected promise for a taste-only task.
  const batch = buildProjectLearningBatch(input.projectId, input.commits, options);
  if (!batch) return { processed: false, candidates: 0 };
  diagnostics.record({ kind: "learner_triggered", source: "git_history" });
  const raw = await withAdaptiveInferenceSignal(input.signal, options.timeoutMs, (signal) => options.model.infer({ source: "git_history", text: batch.text, projectId: input.projectId, signal }));
  input.signal?.throwIfAborted();
  // A concurrent /taste adaptive off is a persistence boundary. The provider
  // request may already have been issued, but its result must not create evidence
  // or checkpoints once the opt-out is observable.
  if (!adaptiveLearningEnabled(options.home)) throw new Error("adaptive learning disabled");
  if (!Array.isArray(raw)) throw new Error("adaptive git learner returned non-array output");
  const parsed = parseAdaptiveTasteCandidates(raw);
  if (parsed.length !== raw.length) throw new Error("adaptive git learner returned malformed candidates");
  if (parsed.some((candidate) => candidate.source !== "git_history")) throw new Error("adaptive git learner returned wrong-source candidates");
  const candidates = parsed.map(c => ({ ...c, scope: "project" as const, projectId: input.projectId }));
  diagnostics.record({ kind: "candidates_proposed", source: "git_history", count: candidates.length });
  const compiler = new CorrectionCompiler(options); let stored = 0;
  const evidenceSessionId = `adaptive:git:${batch.cursor}`;
  for (const c of candidates) {
   input.signal?.throwIfAborted();
   if (!adaptiveLearningEnabled(options.home)) throw new Error("adaptive learning disabled");
   try { compiler.observe({ ...adaptiveCandidateToEvidence(c, evidenceSessionId), source: "git_history" }); stored++; }
   catch (error) { if (error instanceof CorrectionInputError) continue; throw error; }
  }
  input.signal?.throwIfAborted();
  if (!adaptiveLearningEnabled(options.home)) throw new Error("adaptive learning disabled");
  markProjectLearningBatch(input.projectId, batch, options.home);
  diagnostics.record({ kind: "source_processed", source: "git_history", count: stored });
  diagnostics.record({ kind: "processing_cursor", source: "git_history", cursor: batch.cursor });
  return { processed: true, candidates: stored, cursor: batch.cursor };
 } catch (error) {
  diagnostics.record({ kind: "learner_failure", source: "git_history" });
  return { processed: false, candidates: 0, error: error instanceof Error ? error.message : "project learning failed" };
 }
}
