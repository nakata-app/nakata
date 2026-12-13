// red-swarm types: Director + 49 logical worker orchestration.
// Read-only Phase 0 uyumlu. Exploit payload tipi yok.

export type WorkerState =
  | "PENDING"
  | "ASSIGNED"
  | "RUNNING"
  | "REPORTED"
  | "VERIFYING"
  | "MERGED"
  | "RE-TASKED"
  | "DROPPED";

export type DirectorState =
  | "IDLE"
  | "DECOMPOSE"
  | "ASSIGN"
  | "COLLECT"
  | "CROSS_CHECK"
  | "RE_TASK"
  | "SYNTHESIZE"
  | "DONE";

export type Confidence = "high" | "medium" | "low";

export interface Evidence {
  kind: "file" | "endpoint" | "code" | "service" | "config" | "dependency" | "test";
  ref: string; // dosya yolu ve satir, ornek: src/gateway/channels.ts:141
  note?: string;
}

export interface WorkerResult {
  workerId: string; // "Agent 01"
  taskId: string;
  status: "REPORTED" | "NO_TARGET_FOUND";
  findings: string[];
  evidence: Evidence[];
  confidence: Confidence;
}

export interface SwarmTask {
  taskId: string; // "T-001"
  workerId: string;
  wave: number;
  dimension: string;
  brief: string; // read-only gorev tanimi
  state: WorkerState;
  result?: WorkerResult;
}

export interface RunState {
  runId: string;
  phase: string;
  director: DirectorState;
  concurrency: number;
  currentWave: number;
  totalWaves: number;
}
