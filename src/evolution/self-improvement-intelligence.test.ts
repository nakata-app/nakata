import { expect, test } from "bun:test";
import { diagnoseEpisode, type DiagnosticKind } from "./diagnosis.ts";
import {
 clusterSignals,
 criticProposal,
 evolutionMemory,
 regularizationPolicy,
 signalsFromEpisode,
 type EvolutionDecision,
 type EvolutionProposal,
 type EvolutionRecord,
} from "./self-improvement.ts";
import type { EpisodeOutcome, ToolTraceEntry } from "./types.ts";

function episode(episodeId: string, stopReason: string, overrides: Partial<EpisodeOutcome> = {}): EpisodeOutcome {
 return {
  version: 1,
  episodeId,
  sessionId: "gen034",
  repository: { cwdDigest: "cwd", initialHead: null, attestation: "none" },
  hashes: { model: "m", prompt: "p", toolSchema: "t" },
  toolTrace: [],
  workspace: { beforeHash: "a", afterHash: "a" },
  mutations: [],
  checks: [],
  stopReason,
  durationMs: 1,
  tokens: { input: 1, output: 1 },
  costUsd: 0,
  outcome: "FAILED",
  startedAt: "2026-01-01T00:00:00.000Z",
  finishedAt: "2026-01-01T00:00:01.000Z",
  ...overrides,
 };
}

function failedTools(name: string, inputHash: string, count: number): ToolTraceEntry[] {
 return Array.from({ length: count }, (_, index) => ({
  sequence: index + 1,
  name,
  inputHash,
  resultHash: "error",
  isError: true,
  durationMs: 100,
 }));
}

function proposal(description: string, targets = ["src/agent/engine.ts"]): EvolutionProposal {
 return {
  id: "p", hypothesisId: "h", level: "runtime", description, targets,
  expectedBenefit: "lower latency", estimatedEdits: 2,
 };
}

function record(
 id: string,
 decision: EvolutionDecision,
 description: string,
 mechanism = "runProviderAttempt retry latency",
 targets = ["src/agent/engine.ts"],
): EvolutionRecord {
 return {
  version: 1, id, timestamp: "2026-01-01T00:00:00.000Z", parent: "root", trigger: "provider retry",
  hypothesis: {
   id: "h", clusterKey: "runtime:provider", mechanism,
   prediction: "improve", falsification: "fails", confidence: .9,
  },
  proposal: proposal(description, targets),
  evidence: {
   regression: 0, complexityDelta: 0, generation: true,
   recognition: true, verification: true, heldOut: decision === "promote" ? 1 : undefined,
  },
  critic: { accepted: true, reasons: [] }, decision,
  previousHash: "previous", hash: "hash",
 };
}

test("GEN-034 runtime and bilingual diagnosis: 8/8", () => {
 const repeated = episode("retry", "repeated failed tool", {
  toolTrace: failedTools("Bash", "unchanged-input", 5),
 });
 const cases: { label: string; episode: EpisodeOutcome; expected: DiagnosticKind }[] = [
  { label: "429 rate limit", episode: episode("429", "429 rate limit: retry-after 17s"), expected: "harness" },
  { label: "503 Turkish overload", episode: episode("503", "503 Model şu anda dolu"), expected: "harness" },
  { label: "context overflow", episode: episode("context", "context_length_exceeded: prompt is too long"), expected: "harness" },
  { label: "English/Turkish loop", episode: episode("loop", "reasoning loop detected; sonsuz döngü"), expected: "reasoning" },
  { label: "Turkish verification", episode: episode("verify", "doğrulama regresyon kanıt hatası"), expected: "verification" },
  { label: "Turkish visual", episode: episode("visual", "görsel ekran görüntüsü yanlış okundu"), expected: "perception" },
  { label: "Turkish planning", episode: episode("planning", "planlama kapsam hatası"), expected: "planning" },
  { label: "five unchanged failed Bash retries", episode: repeated, expected: "efficiency" },
 ];
 let correct = 0;
 for (const row of cases) {
  const actual = diagnoseEpisode(row.episode);
  expect(actual.primary, row.label).toBe(row.expected);
  if (actual.primary === row.expected) correct++;
 }
 expect(diagnoseEpisode(repeated).directEvidence)
  .toContain("retried failing tool Bash with identical input");
 expect(correct).toBe(8);
 console.log(`GEN-034 DIAGNOSIS: ${correct}/8 = ${Math.round(correct / 8 * 100)}%`);
});

test("GEN-034 volatile stop reasons and per-episode signal dedup: 4/4", () => {
 const a = episode("a", "429 retry-after: 17s (req_a1b2c3d4)");
 const b = episode("b", "429 retry-after: 42s (req_e5f6a7b8)");
 const outcomeA = signalsFromEpisode(a).find(s => s.key.startsWith("outcome:"))!;
 const outcomeB = signalsFromEpisode(b).find(s => s.key.startsWith("outcome:"))!;
 const same429 = outcomeA.key === outcomeB.key
  && clusterSignals([...signalsFromEpisode(a), ...signalsFromEpisode(b)]).some(c => c.key === outcomeA.key && c.frequency === 2);

 const fourBash = signalsFromEpisode(episode("bash", "tool error", {
  toolTrace: failedTools("Bash", "same", 4),
 }));
 const dedup = fourBash.filter(s => s.key === "tool:Bash");
 const dedupCorrect = dedup.length === 1 && dedup[0]!.severity === 1;

 const first = episode("time-a", "503 at 2026-11-21T12:30:44Z pid=1234 trace_afa512cb 0xabcdef0123");
 const second = episode("time-b", "503 at 2026-11-22T13:40:25Z pid=9876 trace_bbd513fe 0xfeeded1122");
 const timeA = signalsFromEpisode(first).find(s => s.key.startsWith("outcome:"))!;
 const timeB = signalsFromEpisode(second).find(s => s.key.startsWith("outcome:"))!;
 const volatileCorrect = timeA.key === timeB.key
  && clusterSignals([...signalsFromEpisode(first), ...signalsFromEpisode(second)]).some(c => c.key === timeA.key && c.frequency === 2);

 const distinctCodes = signalsFromEpisode(episode("different", "503 retry-after: 17s (req_a1b2c3d4)"))
  .find(s => s.key.startsWith("outcome:"))!.key !== outcomeA.key;
 const checks = [same429, dedupCorrect, volatileCorrect, distinctCodes];
 checks.forEach((passed, index) => expect(passed, `signal case ${index + 1}`).toBe(true));
 console.log(`GEN-034 SIGNALS: ${checks.filter(Boolean).length}/4 = ${Math.round(checks.filter(Boolean).length / 4 * 100)}%`);
});

test("GEN-034 paraphrase critic and promoted-first multilingual evolution memory: 6/6", () => {
 const policy = regularizationPolicy(1);
 const failed = record("failed", "reject", "Replace polling with event-driven settlement");
 const history = [failed];
 const normalizedDuplicate = criticProposal(
  proposal("  REPLACE, polling with event driven settlement!!! "), policy, history,
 );
 const reorderedDuplicate = criticProposal(
  proposal("Event driven settlement with polling replace"), policy, history,
 );
 const distinctProposal = criticProposal(
  proposal("Introduce bounded context summarization for long agent sessions", ["src/memory/compact.ts"]),
  policy, history,
 );

 const providerPromoted = record("provider-promoted", "promote", "Improve runProviderAttempt retry handling");
 const providerRejected = record("provider-rejected", "reject", "retry retry retry retry provider attempt retry");
 const providerSearch = evolutionMemory("provider attempt retry", [providerRejected, providerPromoted]);
 const sqlitePromoted = record("sqlite-promoted", "promote", "Optimize SQLiteStore sorgu gecikmesi", "SQLiteStore sorgu gecikmesi", ["src/db/SQLiteStore.ts"]);
 const sqliteSearch = evolutionMemory("SQLiteStore sorgu gecikmesi", [sqlitePromoted]);
 const promotedFirst = evolutionMemory("provider attempt retry", [providerRejected, providerPromoted])[0]?.id === "provider-promoted";

 const checks = [
  !normalizedDuplicate.accepted && normalizedDuplicate.reasons.includes("an equivalent proposal already failed"),
  !reorderedDuplicate.accepted && reorderedDuplicate.reasons.includes("an equivalent proposal already failed"),
  distinctProposal.accepted,
  providerSearch.some(r => r.id === "provider-promoted"),
  sqliteSearch[0]?.id === "sqlite-promoted",
  promotedFirst,
 ];
 checks.forEach((passed, index) => expect(passed, `memory case ${index + 1}`).toBe(true));
 expect(evolutionMemory("retry", [providerPromoted], 0)).toEqual([]);
 expect(evolutionMemory("retry", [providerPromoted], Infinity)).toEqual([]);
 expect(evolutionMemory("retry", [providerPromoted], Number.NaN)).toEqual([]);
 expect(evolutionMemory("no overlapping terms", [providerPromoted])).toEqual([]);
 console.log(`GEN-034 CRITIC + MEMORY: ${checks.filter(Boolean).length}/6 = ${Math.round(checks.filter(Boolean).length / 6 * 100)}%`);
});

test("GEN-034 isolated Turkish keywords and additional runtime failure variants", () => {
 const cases: [string, DiagnosticKind][] = [
  ["araç", "tool"],
  ["komut", "tool"],
  ["yavaş", "efficiency"],
  ["gecikme", "efficiency"],
  ["zaman aşımı", "execution"],
  ["mantık", "reasoning"],
  ["oturum", "harness"],
  ["çıktı üretmedi", "generation"],
  ["görsel", "perception"],
  ["strateji", "planning"],
  ["doğrulama", "verification"],
  ["529 provider overloaded", "harness"],
  ["stream stalled", "harness"],
  ["continuation loop detected", "reasoning"],
  ["empty poll", "reasoning"],
 ];
 for (const [symptom, kind] of cases) {
  expect(diagnoseEpisode(episode(symptom, symptom)).primary, symptom).toBe(kind);
 }
 console.log(`GEN-034 ADDITIONAL COVERAGE: ${cases.length}/${cases.length}`);
});
