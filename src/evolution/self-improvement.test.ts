import { expect,test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { appendEvolutionRecord, clusterSignals, criticProposal, decidePromotion, evolutionMemory, makeHypothesis, readEvolutionLedger, regularizationPolicy, type EvolutionProposal } from "./self-improvement.ts";

const proposal:EvolutionProposal={id:"p1",hypothesisId:"h1",level:"runtime",description:"replace polling with event-driven settlement",targets:["src/agent/engine.ts"],expectedBenefit:"lower idle latency",estimatedEdits:2};
test("promotion rejects missing, non-finite and out-of-range measurements", () => {
 const valid = {regression:0,heldIn:1,heldOut:1,adversarial:true,repeatability:.9,costDelta:-1,complexityDelta:0,generation:true,recognition:true,verification:true};
 const policy = regularizationPolicy(0), critic = criticProposal(proposal, policy);
 for (const field of ["regression", "heldIn", "heldOut", "repeatability", "complexityDelta"] as const) {
  for (const value of [NaN, Infinity, -Infinity, undefined, null]) {
   expect(decidePromotion({...valid, [field]: value} as typeof valid, critic, policy)).toBe("reject");
  }
 }
 expect(decidePromotion({...valid, repeatability: 1.1}, critic, policy)).toBe("reject");
 expect(decidePromotion({...valid, costDelta: NaN}, critic, policy)).toBe("reject");
 expect(criticProposal({...proposal, estimatedEdits: NaN}, policy).accepted).toBe(false);
});

test("ledger refuses a symlink leaf on read and append without changing the target", () => {
 const home = mkdtempSync(join(tmpdir(), "evo-symlink-"));
 try {
  const dir = join(home, ".svelka", "evolution");
  mkdirSync(dir, {recursive:true});
  const target = join(home, "unrelated.jsonl");
  writeFileSync(target, "");
  symlinkSync(target, join(dir, "improvements.jsonl"));
  expect(() => readEvolutionLedger(home)).toThrow();
  const hypothesis = makeHypothesis({key:"x",kind:"tool",episodeIds:["a","b"],evidence:["failed"],frequency:2,severity:1}, "cause", "improve", "regress");
  expect(() => appendEvolutionRecord({id:"symlink",parent:"p",trigger:"x",hypothesis,proposal,evidence:{regression:0,complexityDelta:0,generation:true,recognition:false,verification:false},critic:{accepted:true,reasons:[]},decision:"reject"}, home)).toThrow();
  expect(readFileSync(target, "utf8")).toBe("");
 } finally { rmSync(home, {recursive:true,force:true}); }
});
test("regularized promotion requires held-out adversarial recognition and verification",()=>{
 const policy=regularizationPolicy(30), critic=criticProposal(proposal,policy);
 expect(critic.accepted).toBe(true);
 expect(decidePromotion({regression:0,heldIn:1,heldOut:1,adversarial:true,repeatability:.9,costDelta:-1,complexityDelta:0,generation:true,recognition:true,verification:true},critic,policy)).toBe("promote");
 expect(decidePromotion({regression:0,heldIn:1,repeatability:1,costDelta:0,complexityDelta:0,generation:true,recognition:true,verification:true},critic,policy)).toBe("reject");
});
test("critic rejects benchmark hacks and repeated failed proposals",()=>{
 const policy=regularizationPolicy(0); expect(criticProposal({...proposal,description:"hard-code benchmark fixture"},policy).accepted).toBe(false);
});
test("failure signals cluster only with repeated evidence",()=>{
 const rows=[{episodeId:"a",kind:"tool" as const,key:"tool:Bash",severity:.8,evidence:"failed"},{episodeId:"b",kind:"tool" as const,key:"tool:Bash",severity:1,evidence:"failed"}];
 expect(clusterSignals(rows)[0]?.frequency).toBe(2);
});
test("hypotheses are stable and evidence-grounded",()=>{
 const c=clusterSignals([{episodeId:"a",kind:"tool",key:"tool:Bash",severity:1,evidence:"x"},{episodeId:"b",kind:"tool",key:"tool:Bash",severity:1,evidence:"x"}])[0]!;
 expect(makeHypothesis(c,"race","latency falls","ordering regression").id).toBe(makeHypothesis(c,"race","latency falls","ordering regression").id);
});
test("ledger is chained and searchable as evolution memory",()=>{
 const home=mkdtempSync(join(tmpdir(),"evo-ledger-")); const h=makeHypothesis({key:"latency",kind:"efficiency",episodeIds:["a","b"],evidence:["slow"],frequency:2,severity:.8},"async settlement","latency falls","ordering fails");
 const critic={accepted:true,reasons:[]}; const evidence={regression:0,heldIn:1,heldOut:1,adversarial:true,repeatability:1,costDelta:-1,complexityDelta:0,generation:true,recognition:true,verification:true};
 appendEvolutionRecord({id:"e1",parent:"abc",trigger:"latency",hypothesis:h,proposal,evidence,critic,decision:"promote"},home);
 expect(readEvolutionLedger(home)).toHaveLength(1); expect(evolutionMemory("event runtime",readEvolutionLedger(home))).toHaveLength(1);
 const path=join(home,".svelka","evolution","improvements.jsonl"); writeFileSync(path,readFileSync(path,"utf8").replace('"decision":"promote"','"decision":"reject"'));
 expect(()=>readEvolutionLedger(home)).toThrow();
});


test("multi-objective uncertainty defers a promising candidate instead of promoting it",()=>{
 const policy=regularizationPolicy(30), critic=criticProposal(proposal,policy);
 const decision=decidePromotion({
  regression:0,heldIn:1,heldOut:1,adversarial:true,repeatability:.9,
  complexityDelta:0,generation:true,recognition:true,verification:true,
  objectives:{
   deltas:{correctness:.2,generalization:.1},
   constraints:[],
   uncertaintyDebt:{unverifiedClaims:0,missingEvidence:1,skippedChecks:0,inconclusiveRuns:0},
   attributionConfidence:.9,
  },
 },critic,policy);
 expect(decision).toBe("defer");
});
