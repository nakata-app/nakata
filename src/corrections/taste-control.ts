import { CorrectionCompiler } from "./compiler.ts";
import { adaptiveLearningEnabled, setAdaptiveLearningEnabled } from "./adaptive-settings.ts";
import { readCorrectionState } from "./store.ts";
import { renderTasteReport } from "./taste-report.ts";
import type { CorrectionCandidate, CorrectionCompilerOptions, CorrectionStoreOptions } from "./types.ts";
export function tasteStatus(options: CorrectionStoreOptions = {}) { const state = readCorrectionState(options); return { adaptive: adaptiveLearningEnabled(options.home), active: state.candidates.filter(c => c.status === "promoted").length, candidates: state.candidates.filter(c => c.status === "candidate").length, rejected: state.candidates.filter(c => c.status === "rejected").length }; }
export function tasteInspect(options: CorrectionStoreOptions = {}): string { return renderTasteReport(options); }
function resolveCandidate(id: string, options: CorrectionStoreOptions): CorrectionCandidate { const state=readCorrectionState(options); const exactIndex=state.candidateIndex[id]; if(exactIndex!==undefined) return state.candidates[exactIndex]!; const matches=state.candidates.filter(c=>c.id.startsWith(id)); if(matches.length===1) return matches[0]!; if(matches.length===0) throw new Error("correction candidate not found"); throw new Error("ambiguous correction candidate id"); }
export function tasteReject(id: string, reason = "rejected by user", options: CorrectionCompilerOptions = {}) { const candidate=resolveCandidate(id,options); return candidate.status === "rejected" ? candidate : new CorrectionCompiler(options).rollback(candidate.id, reason); }
export function tasteAdaptive(enabled: boolean, options: CorrectionStoreOptions = {}): boolean { setAdaptiveLearningEnabled(enabled, options.home); return adaptiveLearningEnabled(options.home); }
