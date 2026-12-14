// Refusal Ledger, store.
// Append-only JSONL + atomic state. Mirrors proof-chain/store.ts pattern.

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { RefusalRecord, LedgerState } from "./types.ts";

function ledgerDir(): string {
  return join(homedir(), ".svelka", "refusal-ledger");
}

function ledgerPath(): string {
  return join(ledgerDir(), "ledger.jsonl");
}

function statePath(): string {
  return join(ledgerDir(), "state.json");
}

const EMPTY_STATE: LedgerState = { lastSeq: 0, totalRefusals: 0 };

export function readState(): LedgerState {
  const p = statePath();
  if (!existsSync(p)) return { ...EMPTY_STATE };
  try {
    const parsed = JSON.parse(readFileSync(p, "utf-8"));
    return {
      lastSeq: typeof parsed.lastSeq === "number" ? parsed.lastSeq : 0,
      totalRefusals: typeof parsed.totalRefusals === "number" ? parsed.totalRefusals : 0,
    };
  } catch {
    return { ...EMPTY_STATE };
  }
}

function writeState(state: LedgerState): void {
  const dir = ledgerDir();
  mkdirSync(dir, { recursive: true });
  const p = statePath();
  const tmp = p + ".tmp";
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf-8");
  renameSync(tmp, p);
}

export function readLedger(): RefusalRecord[] {
  const p = ledgerPath();
  if (!existsSync(p)) return [];
  try {
    return readFileSync(p, "utf-8")
      .split("\n")
      .filter(l => l.trim())
      .map(l => JSON.parse(l) as RefusalRecord);
  } catch {
    return [];
  }
}

export function appendRefusal(params: {
  sessionId: string;
  decision: string;
  reason: string;
  area?: string;
  revisitWhen?: string;
}): RefusalRecord {
  const state = readState();
  const record: RefusalRecord = {
    seq: state.lastSeq + 1,
    sessionId: params.sessionId,
    timestamp: Date.now(),
    decision: params.decision,
    reason: params.reason,
    area: params.area,
    revisitWhen: params.revisitWhen,
  };

  const dir = ledgerDir();
  mkdirSync(dir, { recursive: true });
  writeFileSync(ledgerPath(), JSON.stringify(record) + "\n", { flag: "a" });

  writeState({ lastSeq: record.seq, totalRefusals: state.totalRefusals + 1 });
  return record;
}
