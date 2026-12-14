import { createHash } from "node:crypto";
import { appendFileSync, closeSync, constants, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runtimeHome } from "../profile/runtime.ts";
import type { EpisodeOutcome } from "./types.ts";
import { diagnoseEpisode, type DiagnosticKind } from "./diagnosis.ts";
import { objectiveGate, type ObjectiveEvidence, type ObjectiveVector } from "./objectives.ts";
import { assertNoSymlinkAncestors } from "../utils/private-path.ts";
import { withDirLock } from "../utils/dir-lock.ts";

export type FailureKind = DiagnosticKind;
export type MutationLevel = "prompt"|"context"|"tool_policy"|"organization"|"orchestration"|"runtime"|"source";
export interface EvolutionSignal { episodeId:string; kind:FailureKind; key:string; severity:number; evidence:string; }
export interface FailureCluster { key:string; kind:FailureKind; episodeIds:string[]; evidence:string[]; frequency:number; severity:number; }
export type HypothesisOrigin = "internal"|"external"|"synthesized";
export interface ResearchEvidence { source:string; title:string; url?:string; summary:string; mechanisms:string[]; observedAt?:string; }
export interface EvolutionHypothesis { id:string; clusterKey:string; mechanism:string; prediction:string; falsification:string; confidence:number; origin?:HypothesisOrigin; research?:ResearchEvidence[]; }
export interface EvolutionProposal { id:string; hypothesisId:string; level:MutationLevel; description:string; targets:string[]; expectedBenefit:string; estimatedEdits:number; }
export interface RegularizationPolicy { maxEdits:number; maxTargets:number; allowedLevels:MutationLevel[]; requireHeldOut:boolean; requireAdversarial:boolean; maxRegression:number; }
export interface CandidateEvidence {
 regression:number;
 heldIn?:number;
 heldOut?:number;
 adversarial?:boolean;
 repeatability?:number;
 costDelta?:number;
 complexityDelta:number;
 generation:boolean;
 recognition:boolean;
 verification:boolean;
 objectives?:ObjectiveEvidence;
}
export interface CriticVerdict { accepted:boolean; reasons:string[]; }
export type EvolutionDecision = "promote"|"reject"|"defer";
export interface EvolutionLabEvidence {
 campaignId:string;
 attemptId:string;
 candidateDigest:string;
 modelConfigDigest?:string;
 runtimeDigest?:string;
 selectionVerdict:"ACCEPT"|"REJECT"|"INCONCLUSIVE"|null;
 selectionReason:string|null;
 taskCount:number;
 wins:number;
 losses:number;
 meanGain:number|null;
 pValue:number|null;
 objectiveGains?:ObjectiveVector;
 criticalPassed:boolean|null;
 complete:boolean|null;
 infrastructureOk:boolean|null;
 usageMicros:number|null;
 changedPaths:string[];
}
export interface EvolutionRecord {
 version:1;
 id:string;
 timestamp:string;
 parent:string;
 trigger:string;
 hypothesis:EvolutionHypothesis;
 proposal:EvolutionProposal;
 evidence:CandidateEvidence;
 critic:CriticVerdict;
 decision:EvolutionDecision;
 lab?:EvolutionLabEvidence;
 previousHash:string;
 hash:string;
}

const GENESIS="0".repeat(64);
const order: MutationLevel[]=["prompt","context","tool_policy","organization","orchestration","runtime","source"];
const clamp=(n:number)=>Math.max(0,Math.min(1,n));
const id=(prefix:string,value:string)=>prefix+"-"+createHash("sha256").update(value).digest("hex").slice(0,16);

function normalizeSignalStopReason(stopReason: string): string {
 const normalized = stopReason.normalize("NFKC").toLowerCase()
  // Replace volatile identifiers before general hexadecimal/number sequences.
  .replace(/\b\d{4}-\d{2}-\d{2}t\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:z|[+-]\d{2}:?\d{2})?\b/g, "<id>")
  .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, "<id>")
  .replace(/\b(?:req|obs|trace|span)[_-][a-z0-9_-]+\b/g, "<id>")
  .replace(/\b0x[0-9a-f]+\b|\b[0-9a-f]{8,}\b/g, "<id>")
  .replace(/\b\d+(?:\.\d+)?\s*(?:milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|hours?|hrs?)\b/g, "<dur>")
  // Preserve HTTP error codes; 429 and 503 are different failure classes.
  .replace(/\b\d+(?:\.\d+)?\b/g, (num) => /^\d{3}$/.test(num) && Number(num) >= 100 && Number(num) <= 599 ? num : "<num>");
 return normalized.replace(/\s+/g, " ").trim() || "unknown";
}

export function signalsFromEpisode(ep:EpisodeOutcome): EvolutionSignal[] {
 const diagnosis=diagnoseEpisode(ep);
 const signals=new Map<string,{signal:EvolutionSignal;count:number}>();
 const push=(signal:EvolutionSignal, repeatedTool=false):void=>{
  const previous=signals.get(signal.key);
  if(!previous){signals.set(signal.key,{signal,count:1});return;}
  previous.count++;
  previous.signal.severity=repeatedTool
   ? clamp(.7+(previous.count-1)*.1)
   : Math.max(previous.signal.severity,signal.severity);
  if(repeatedTool) previous.signal.evidence=`${previous.count} ${signal.evidence} attempts`;
 };
 for(const tool of ep.toolTrace) if(tool.isError) {
  const organization=/^(?:Swarm|Agent|Workflow|Zeus|Fleet|Nest)/i.test(tool.name);
  push({episodeId:ep.episodeId,kind:organization?"organization":"tool",key:`${organization?"organization":"tool"}:${tool.name}`,severity:.7,evidence:`${tool.name} failed`},true);
 }
 for(const check of ep.checks) if(check.status==="failed") push({episodeId:ep.episodeId,kind:"verification",key:`check:${check.checkId??check.name}`,severity:check.required?1:.6,evidence:`${check.name} failed`});
 if(ep.outcome==="FAILED") push({episodeId:ep.episodeId,kind:diagnosis.primary,key:`outcome:${diagnosis.primary}:${normalizeSignalStopReason(ep.stopReason||"failed")}`,severity:Math.max(.6,diagnosis.confidence),evidence:diagnosis.directEvidence[0]??"episode failed"});
 if(ep.outcome==="BLOCKED") push({episodeId:ep.episodeId,kind:diagnosis.primary,key:`blocked:${diagnosis.primary}:${normalizeSignalStopReason(ep.stopReason||"unknown")}`,severity:Math.max(.6,diagnosis.confidence),evidence:diagnosis.directEvidence[0]??"episode blocked"});
 const total=ep.toolTrace.length, repeated=total-new Set(ep.toolTrace.map(t=>t.name+":"+t.inputHash)).size;
 if(total>=4 && repeated/total>=.35) push({episodeId:ep.episodeId,kind:"efficiency",key:"efficiency:repeated-tools",severity:clamp(repeated/total),evidence:`${repeated}/${total} repeated tool calls`});
 return [...signals.values()].map(({signal})=>signal);
}

export function clusterSignals(signals:readonly EvolutionSignal[], minEvidence=2):FailureCluster[] {
 const groups=new Map<string,EvolutionSignal[]>();
 for(const s of signals){const a=groups.get(s.key)??[]; a.push(s); groups.set(s.key,a);}
 return [...groups.entries()].filter(([,a])=>new Set(a.map(x=>x.episodeId)).size>=minEvidence).map(([key,a])=>({
  key,kind:a[0]!.kind,episodeIds:[...new Set(a.map(x=>x.episodeId))],evidence:[...new Set(a.map(x=>x.evidence))],
  frequency:new Set(a.map(x=>x.episodeId)).size,severity:a.reduce((n,x)=>n+x.severity,0)/a.length
 })).sort((a,b)=>b.severity*b.frequency-a.severity*a.frequency);
}

export function makeHypothesis(cluster:FailureCluster, mechanism:string, prediction:string, falsification:string):EvolutionHypothesis {
 const body=[cluster.key,mechanism,prediction,falsification].join("\0");
 return {id:id("hyp",body),clusterKey:cluster.key,mechanism,prediction,falsification,confidence:clamp(.45+Math.log2(cluster.frequency+1)*.12+cluster.severity*.2),origin:"internal"};
}

export function proposalForHypothesis(h:EvolutionHypothesis, cluster:FailureCluster):EvolutionProposal {
 const level:MutationLevel = cluster.kind==="organization" ? "organization" : cluster.kind==="efficiency" || cluster.kind==="tool" ? "tool_policy" : cluster.kind==="verification" ? "orchestration" : cluster.kind==="execution" || cluster.kind==="harness" ? "runtime" : cluster.kind==="artifact" ? "orchestration" : cluster.kind==="perception" ? "context" : "prompt";
 const target = level==="organization" ? "swarm organization policy" : level==="tool_policy" ? "tool execution policy" : level==="orchestration" ? "verification orchestration" : "agent guidance";
 const description = `Address ${cluster.key} at the smallest ${level} layer; test hypothesis: ${h.mechanism}`;
 return {id:id("proposal",h.id+"\0"+level),hypothesisId:h.id,level,description,targets:[target],expectedBenefit:h.prediction,estimatedEdits:1};
}

export function regularizationPolicy(historySize:number):RegularizationPolicy {
 const mature=historySize>=20;
 return {maxEdits:mature?3:6,maxTargets:mature?2:4,allowedLevels:order,requireHeldOut:true,requireAdversarial:true,maxRegression:0};
}

function normalizeComparisonText(value:string):string {
 return value.normalize("NFKD").replace(/ı/g,"i").replace(/\p{M}/gu,"").toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu," ").trim().replace(/\s+/g," ");
}
function meaningfulTokens(value:string):Set<string> {
 const stopWords=new Set(["the","and","for","with","from","into","that","this","but","are","was","bir","icin","ile"]);
 return new Set(normalizeComparisonText(value).split(" ").filter(token=>token.length>=3 && !stopWords.has(token)));
}
function wordJaccard(a:Set<string>,b:Set<string>):number {
 if(a.size===0||b.size===0) return 0;
 const common=[...a].filter(token=>b.has(token)).length;
 return common/(a.size+b.size-common);
}

export function criticProposal(proposal:EvolutionProposal, policy:RegularizationPolicy, history:readonly EvolutionRecord[]=[]):CriticVerdict {
 const reasons:string[]=[];
 if(!policy.allowedLevels.includes(proposal.level)) reasons.push("mutation level is not allowed");
 if(!Number.isSafeInteger(proposal.estimatedEdits) || proposal.estimatedEdits<1 || proposal.estimatedEdits>policy.maxEdits) reasons.push("mutation exceeds edit budget");
 if(proposal.targets.length<1 || proposal.targets.length>policy.maxTargets) reasons.push("mutation exceeds target budget");
 if(proposal.description.length<12) reasons.push("proposal is not specific enough");
 const normalized=normalizeComparisonText(proposal.description);
 const terms=meaningfulTokens(proposal.description);
 const targets=new Set(proposal.targets.map(normalizeComparisonText));
 const duplicate=history.some(r=>{
  if(r.decision!=="reject"||r.proposal.level!==proposal.level) return false;
  if(normalized===normalizeComparisonText(r.proposal.description)) return true;
  const sharedTarget=r.proposal.targets.some(target=>targets.has(normalizeComparisonText(target)));
  return sharedTarget && wordJaccard(terms,meaningfulTokens(r.proposal.description))>=.75;
 });
 if(duplicate) reasons.push("an equivalent proposal already failed");
 const lower=proposal.description.toLowerCase();
 if(/benchmark|fixture|hard.?code|special.?case/.test(lower)) reasons.push("proposal appears benchmark-specific");
 return {accepted:reasons.length===0,reasons};
}

export function decidePromotion(e:CandidateEvidence, critic:CriticVerdict, policy:RegularizationPolicy):EvolutionDecision {
 if(critic.accepted!==true || e.generation!==true || e.recognition!==true || e.verification!==true) return "reject";
 // NaN makes both positive and negative comparisons false; validate measurements first.
 if(![e.regression,e.heldIn,e.repeatability,e.complexityDelta,policy.maxRegression].every(Number.isFinite)) return "reject";
 if(e.heldOut!==undefined && !Number.isFinite(e.heldOut)) return "reject";
 if(e.costDelta!==undefined && !Number.isFinite(e.costDelta)) return "reject";
 if(e.regression<0 || e.repeatability!>1) return "reject";
 if(e.objectives){
  const objective=objectiveGate(e.objectives);
  if(objective.decision==="reject") return "reject";
  if(objective.decision==="defer") return "defer";
 }
 if(e.regression>policy.maxRegression || e.heldIn===undefined || e.heldIn<=0 || e.repeatability===undefined || e.repeatability<.8) return "reject";
 if(policy.requireHeldOut && (e.heldOut===undefined || e.heldOut<=0)) return "reject";
 if(policy.requireAdversarial && e.adversarial!==true) return "reject";
 return "promote";
}

function canonical(r:Omit<EvolutionRecord,"hash">){return JSON.stringify(r);}
export function readEvolutionLedger(home:string=runtimeHome()):EvolutionRecord[]{
 const path=join(home,".svelka","evolution","improvements.jsonl");
 assertNoSymlinkAncestors(path,"evolution improvement ledger");
 let fd:number;
 try { fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK); }
 catch(error) { if((error as NodeJS.ErrnoException).code==="ENOENT") return []; throw error; }
 let text:string;
 try {
  if(!fstatSync(fd).isFile()) throw new Error("evolution improvement ledger is not a regular file");
  text=readFileSync(fd,"utf8");
 } finally { closeSync(fd); }
 const lines=text.trim().split("\n").filter(Boolean); const out:EvolutionRecord[]=[]; let prev=GENESIS;
 for(const line of lines){const r=JSON.parse(line) as EvolutionRecord; const {hash,...body}=r; const expected=createHash("sha256").update(canonical(body)).digest("hex"); if(r.previousHash!==prev||hash!==expected) throw new Error("evolution improvement ledger hash chain is broken"); out.push(r); prev=hash;}
 return out;
}
export function appendEvolutionRecord(input:Omit<EvolutionRecord,"version"|"timestamp"|"previousHash"|"hash">,home:string=runtimeHome()):EvolutionRecord{
 const dir=join(home,".svelka","evolution"), path=join(dir,"improvements.jsonl"); assertNoSymlinkAncestors(path,"evolution improvement ledger"); mkdirSync(dir,{recursive:true,mode:0o700});
 return withDirLock(join(dir, ".improvements.lock"), () => {
  const history=readEvolutionLedger(home), previousHash=history.at(-1)?.hash??GENESIS;
  const body={version:1 as const,...input,timestamp:new Date().toISOString(),previousHash}; const hash=createHash("sha256").update(canonical(body)).digest("hex"); const record={...body,hash};
  const fd=openSync(path,constants.O_WRONLY|constants.O_CREAT|constants.O_APPEND|constants.O_NOFOLLOW|constants.O_NONBLOCK,0o600);
  try {
   if(!fstatSync(fd).isFile()) throw new Error("evolution improvement ledger is not a regular file");
   appendFileSync(fd,JSON.stringify(record)+"\n");
   fsyncSync(fd);
  } finally { closeSync(fd); }
  return record;
 });
}

function compoundTokens(value:string):string[] {
 const folded=value.normalize("NFKD").replace(/ı/g,"i").replace(/\p{M}/gu,"");
 const out:string[]=[];
 for(const symbol of folded.match(/[\p{L}\p{N}_-]+/gu)??[]) {
  const parts=symbol.replace(/([a-z\d])([A-Z])/g,"$1 $2")
   .replace(/([A-Z])([A-Z][a-z])/g,"$1 $2")
   .split(/[_\s-]+/);
  const variants=new Set([symbol.toLowerCase(),...parts.map(p=>p.toLowerCase())]);
  for(const token of variants) if(token.length>=3) out.push(token);
 }
 return out;
}

export function evolutionMemory(query:string,history:readonly EvolutionRecord[],limit=5):EvolutionRecord[]{
 if(!Number.isFinite(limit)||limit<=0) return [];
 const terms=new Set(compoundTokens(query));
 if(terms.size===0) return [];
 return history.map((r,index)=>{
  const tokens=compoundTokens([r.trigger,r.hypothesis.mechanism,r.hypothesis.clusterKey,r.proposal.description,...r.proposal.targets].join(" "));
  const matched=new Set(tokens.filter(t=>terms.has(t)));
  const coverage=matched.size/terms.size;
  const density=tokens.filter(t=>terms.has(t)).length/Math.max(1,tokens.length);
  // Comparable lexical matches favor experimentally promoted lessons; evidence
  // breaks ties without letting raw keyword repetition resurrect failed ones.
  const quality=r.decision==="promote"?4:r.decision==="defer"?2:0;
  const evidence=(typeof r.evidence.heldOut==="number"&&r.evidence.heldOut>0?.75:0)
   +(typeof r.lab?.meanGain==="number"&&r.lab.meanGain>0?.75:0);
  return {r,index,coverage,score:coverage*10+density*2+quality+evidence};
 }).filter(x=>x.coverage>0)
  .sort((a,b)=>b.score-a.score||b.coverage-a.coverage||a.index-b.index)
  .slice(0,Math.floor(limit)).map(x=>x.r);
}