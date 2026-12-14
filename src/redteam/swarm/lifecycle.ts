// red-swarm lifecycle: worker ve director durum makineleri.
// Gecerli worker gecisleri disindaki gecis reddedilir.

import type { DirectorState, WorkerState } from "./types.ts";

const WORKER_GRAPH: Record<WorkerState, WorkerState[]> = {
  PENDING: ["ASSIGNED", "DROPPED"],
  ASSIGNED: ["RUNNING", "DROPPED"],
  RUNNING: ["REPORTED", "DROPPED"],
  REPORTED: ["VERIFYING", "MERGED", "DROPPED"],
  VERIFYING: ["MERGED", "RE-TASKED", "DROPPED"],
	"RE-TASKED": ["ASSIGNED"],
	MERGED: ["RE-TASKED"],
	DROPPED: ["RE-TASKED"],
};

const DIRECTOR_GRAPH: Record<DirectorState, DirectorState[]> = {
  IDLE: ["DECOMPOSE"],
  DECOMPOSE: ["ASSIGN"],
  ASSIGN: ["COLLECT"],
  COLLECT: ["CROSS_CHECK"],
  CROSS_CHECK: ["RE_TASK", "SYNTHESIZE"],
  RE_TASK: ["ASSIGN"],
  SYNTHESIZE: ["DONE"],
  DONE: [],
};

export function canWorkerMove(from: WorkerState, to: WorkerState): boolean {
  return WORKER_GRAPH[from].includes(to);
}

export function canDirectorMove(from: DirectorState, to: DirectorState): boolean {
  return DIRECTOR_GRAPH[from].includes(to);
}
