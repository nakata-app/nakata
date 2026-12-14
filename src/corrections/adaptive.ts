import type { CorrectionEvidenceInput, CorrectionScope, CorrectionSource, OntologyClass } from "./types.ts";

export const ADAPTIVE_TASTE_SCHEMA_VERSION = 1 as const;
export const ADAPTIVE_TASTE_LEARNER_VERSION = "1" as const;

export type AdaptiveTasteSource = "live_conversation" | "git_history" | "historical_session" | "imported_session";
export type AdaptiveTasteCategory = "coding_style" | "verification" | "architecture" | "refactoring" | "dependency" | "error_handling" | "naming" | "documentation" | "workflow";
type AdaptiveTasteScope = Exclude<CorrectionScope, "global">;

export interface AdaptiveTasteReference {
  source: AdaptiveTasteSource;
  ref: string;
}

export interface AdaptiveTasteCandidate {
  statement: string;
  category: AdaptiveTasteCategory;
  scope: AdaptiveTasteScope;
  confidence: number;
  source: AdaptiveTasteSource;
  references: AdaptiveTasteReference[];
  supportingEvidence: string[];
  conflictingEvidence: string[];
  projectId?: string;
  observedAt: number;
  learnerVersion: string;
  schemaVersion: number;
}

const categories = new Set<AdaptiveTasteCategory>(["coding_style", "verification", "architecture", "refactoring", "dependency", "error_handling", "naming", "documentation", "workflow"]);
const sources = new Set<AdaptiveTasteSource>(["live_conversation", "git_history", "historical_session", "imported_session"]);
const scopes = new Set<AdaptiveTasteScope>(["project", "personal"]);
const MAX_MEANINGFUL_NORMALIZATION_CHARS = 4_096;

function strings(value: unknown, max = 12, maxLength = 320): string[] | null {
  if (!Array.isArray(value) || value.length > max) return null;
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return null;
    const text = item.trim();
    if (!text) continue;
    if (text.length > maxLength) return null;
    result.push(text);
  }
  return result;
}

export function parseAdaptiveTasteCandidates(value: unknown): AdaptiveTasteCandidate[] {
  if (!Array.isArray(value) || value.length > 12) return [];
  const result: AdaptiveTasteCandidate[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const statement = typeof item.statement === "string" ? item.statement.trim() : "";
    const confidence = typeof item.confidence === "number" ? item.confidence : NaN;
    const supportingEvidence = strings(item.supportingEvidence);
    const conflictingEvidence = strings(item.conflictingEvidence);
    const referencesRaw = Array.isArray(item.references) ? item.references : null;
    const itemSource = item.source as AdaptiveTasteSource;
    const observedAt = typeof item.observedAt === "number" ? item.observedAt : NaN;
    const projectId = item.projectId === undefined ? undefined : (typeof item.projectId === "string" ? item.projectId.trim() : null);
    if (!statement || statement.length > 320 || !categories.has(item.category as AdaptiveTasteCategory) || !scopes.has(item.scope as AdaptiveTasteScope) || !sources.has(itemSource) || !Number.isFinite(confidence) || confidence < 0 || confidence > 1 || !supportingEvidence || !conflictingEvidence || !referencesRaw || referencesRaw.length > 12 || !Number.isFinite(observedAt) || item.learnerVersion !== ADAPTIVE_TASTE_LEARNER_VERSION || item.schemaVersion !== ADAPTIVE_TASTE_SCHEMA_VERSION || projectId === null || (projectId !== undefined && projectId.length > 200)) continue;
    const references: AdaptiveTasteReference[] = [];
    let badReference = false;
    for (const reference of referencesRaw) {
      if (!reference || typeof reference !== "object") { badReference = true; break; }
      const ref = reference as Record<string, unknown>;
      if (ref.source !== itemSource || typeof ref.ref !== "string" || !ref.ref.trim() || ref.ref.length > 240) { badReference = true; break; }
      references.push({ source: itemSource, ref: ref.ref.trim() });
    }
    if (badReference || references.length === 0) continue;
    result.push({
      statement,
      category: item.category as AdaptiveTasteCategory,
      scope: item.scope as AdaptiveTasteScope,
      confidence,
      source: itemSource,
      references,
      supportingEvidence,
      conflictingEvidence,
      ...(projectId ? { projectId } : {}),
      observedAt,
      learnerVersion: ADAPTIVE_TASTE_LEARNER_VERSION,
      schemaVersion: ADAPTIVE_TASTE_SCHEMA_VERSION,
    });
  }
  return result;
}

export function isMeaningfulTasteTurn(text: string): boolean {
  // The only exact negative cases are short greetings/acknowledgements. Once a
  // turn is already large, normalizing the whole payload cannot change the
  // decision and only adds avoidable allocation/CPU before downstream adaptive
  // runtime bounds get a chance to fail closed.
  if (text.length > MAX_MEANINGFUL_NORMALIZATION_CHARS) return true;
  const normalized = text.trim().toLowerCase();
  if (normalized.length < 24) return false;
  if (/^(hi|hello|hey|thanks|thank you|ok|okay|yes|no|evet|hayır|tamam|sağ ol|teşekkürler)[.! ]*$/.test(normalized)) return false;
  return true;
}

export function adaptiveCandidateToEvidence(candidate: AdaptiveTasteCandidate, sessionId: string): CorrectionEvidenceInput {
  const source: CorrectionSource = "adaptive_inference";
  const ontology: OntologyClass = "preference";
  return {
    sessionId,
    projectId: candidate.projectId,
    source,
    ontology,
    scope: candidate.scope,
    topic: candidate.category,
    statement: candidate.statement,
    verified: false,
    outcome: candidate.conflictingEvidence.length > candidate.supportingEvidence.length ? "rejected" : "accepted",
  };
}
