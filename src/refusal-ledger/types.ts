// Refusal Ledger, types.
// Records conscious decisions NOT to do something, with the reason.

export interface RefusalRecord {
  seq: number;
  sessionId: string;
  timestamp: number;
  decision: string;
  reason: string;
  area?: string;
  revisitWhen?: string;
}

export interface LedgerState {
  lastSeq: number;
  totalRefusals: number;
}
