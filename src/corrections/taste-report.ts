import { preferenceTextIsSafe } from "./compiler.ts";
import { readCorrectionState } from "./store.ts";
import type { CorrectionCandidate, CorrectionStoreOptions } from "./types.ts";

const MAX_ROWS_PER_STATUS = 100;

function reportStatement(candidate: CorrectionCandidate): string {
  if (candidate.statement) {
    if (!preferenceTextIsSafe(candidate.statement)) return "(private preference hidden)";
    return candidate.statement.trim().replace(/\s+/g, " ");
  }
  return candidate.behaviorCode ?? "(private global rule)";
}

function reportId(candidate: CorrectionCandidate): string {
  return candidate.id.replace(/[^a-zA-Z0-9:._-]/g, "?").slice(0, 10);
}

export function renderTasteReport(options: CorrectionStoreOptions = {}): string {
  const state = readCorrectionState(options); const rows = state.candidates.slice().sort((a, b) => b.updatedAt - a.updatedAt);
  const section = (status: "promoted" | "candidate" | "rejected" | "superseded") => {
    const items = rows.filter((c) => c.status === status); if (!items.length) return ["- (none)"];
    const visible = items.slice(0, MAX_ROWS_PER_STATUS).map((c) => `- ${reportId(c)} | ${c.scope} | confidence ${c.confidence.toFixed(2)} | evidence ${c.evidenceIds.length} | reinforced ${c.reinforcementCount ?? 0} | contradicted ${c.contradictionCount ?? 0} | ${reportStatement(c)}`);
    return items.length > MAX_ROWS_PER_STATUS
      ? [...visible, `- ... ${items.length - MAX_ROWS_PER_STATUS} more ${status} item(s) omitted`]
      : visible;
  };
  return ["Taste", "", "Active", ...section("promoted"), "", "Candidates", ...section("candidate"), "", "Rejected", ...section("rejected"), "", "Superseded", ...section("superseded")].join("\n");
}
