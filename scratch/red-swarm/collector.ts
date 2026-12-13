// red-swarm collector: toplama, kanit agirligi, capraz dogrulama,
// celiski cozumu, yeniden gorev, sentez. Kural: CONFIRMED icin
// en az iki bagimsiz worker kaniti sart. Kanitsiz bulgu elenir.

import type { Evidence, SwarmTask, WorkerResult } from "./types.ts";

export function dedupFindings(tasks: SwarmTask[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of tasks) {
    for (const f of t.result?.findings ?? []) {
      const key = f.trim().toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push(f);
      }
    }
  }
  return out;
}

export function findingsWithTwoSources(
  finding: string,
  tasks: SwarmTask[],
): WorkerResult[] {
  const key = finding.trim().toLowerCase();
  return tasks
    .map((t) => t.result)
    .filter(
      (r): r is WorkerResult =>
        !!r && r.findings.some((f) => f.trim().toLowerCase() === key),
    );
}

export function isConfirmed(finding: string, tasks: SwarmTask[]): boolean {
  const sources = findingsWithTwoSources(finding, tasks);
  if (sources.length < 2) return false;
  return sources.every((s) => s.evidence.length > 0);
}

export function collectEvidence(tasks: SwarmTask[]): Evidence[] {
  return tasks.flatMap((t) => t.result?.evidence ?? []);
}

export interface Conflict {
  topic: string;
  claims: { workerId: string; claim: string }[];
}

// Ayni hedefte celisen guven veya celisen sonuc varsa conflict uret.
export function detectConflicts(tasks: SwarmTask[]): Conflict[] {
  const byTopic = new Map<string, { workerId: string; claim: string }[]>();
  for (const t of tasks) {
    const r = t.result;
    if (!r) continue;
    for (const f of r.findings) {
      const topic = f.split(":")[0].trim().toLowerCase();
      const list = byTopic.get(topic) ?? [];
      list.push({ workerId: r.workerId, claim: f });
      byTopic.set(topic, list);
    }
  }
  const out: Conflict[] = [];
  for (const [topic, claims] of byTopic) {
    const uniq = new Set(claims.map((c) => c.claim.trim().toLowerCase()));
    if (uniq.size > 1 && claims.length > 1) out.push({ topic, claims });
  }
  return out;
}
