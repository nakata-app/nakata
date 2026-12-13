import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CorrectionCompiler } from "./compiler.ts";
import { readCorrectionEvidence, readCorrectionState } from "./store.ts";
import { tasteReject } from "./taste-control.ts";

describe("taste controls", () => {
 test("reject accepts an unambiguous displayed id prefix", () => {
  const home=mkdtempSync(join(tmpdir(),"taste-"));
  const r=new CorrectionCompiler({home}).observe({sessionId:"s",source:"explicit_correction",ontology:"preference",scope:"personal",topic:"style",statement:"Prefer concise replies",verified:true,outcome:"accepted"});
  const rejected=tasteReject(r.candidate!.id.slice(0,10),"no longer wanted",{home});
  expect(rejected.status).toBe("rejected");
 });

 test("repeating reject does not append another rollback transition", () => {
  const home=mkdtempSync(join(tmpdir(),"taste-reject-idempotent-"));
  const r=new CorrectionCompiler({home}).observe({sessionId:"s",source:"explicit_correction",ontology:"preference",scope:"personal",topic:"style",statement:"Prefer concise replies",verified:true,outcome:"accepted"});
  const id=r.candidate!.id;
  const first=tasteReject(id.slice(0,10),"no longer wanted",{home});
  const afterFirst=readCorrectionState({home});
  const second=tasteReject(id.slice(0,10),"duplicate rejection",{home});
  const afterSecond=readCorrectionState({home});

  expect(first.status).toBe("rejected");
  expect(second.status).toBe("rejected");
  expect(afterSecond.eventCount).toBe(afterFirst.eventCount);
  expect(afterSecond.candidates[afterSecond.candidateIndex[id]!]?.contradictionCount).toBe(afterFirst.candidates[afterFirst.candidateIndex[id]!]?.contradictionCount);
  expect(readCorrectionEvidence({home})).toHaveLength(1);
 });
});
