export type AdaptiveDiagnosticKind = "learner_triggered" | "source_processed" | "candidates_proposed" | "candidates_deduplicated" | "candidates_promoted" | "candidates_rejected" | "learner_failure" | "processing_cursor";
export interface AdaptiveDiagnostic { kind: AdaptiveDiagnosticKind; at: number; source?: string; count?: number; cursor?: string; detail?: string }
export class AdaptiveDiagnostics {
  private readonly entries: AdaptiveDiagnostic[] = [];
  constructor(private readonly limit = 200) {}
  record(entry: Omit<AdaptiveDiagnostic, "at"> & { at?: number }): void {
    // Diagnostics are operational metadata, never a secondary transcript. Callers may
    // pass provider/error detail for convenience, but retaining arbitrary strings here
    // risks persisting raw user text or model output in inspect/status surfaces.
    const { detail: _privateDetail, ...metadata } = entry;
    this.entries.push({ ...metadata, at: entry.at ?? Date.now() });
    if (this.entries.length > this.limit) this.entries.splice(0, this.entries.length - this.limit);
  }
  snapshot(): readonly AdaptiveDiagnostic[] { return this.entries.slice(); }
}

/** Process-local, metadata-only diagnostics for production adaptive runtimes. */
export const adaptiveDiagnostics = new AdaptiveDiagnostics();
