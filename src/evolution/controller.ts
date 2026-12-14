import type { EpisodeOutcome } from "./types.ts";
import { clusterSignals, criticProposal, evolutionMemory, makeHypothesis, proposalForHypothesis, readEvolutionLedger, regularizationPolicy, signalsFromEpisode, type EvolutionHypothesis, type EvolutionProposal, type EvolutionRecord, type FailureCluster, type ResearchEvidence } from "./self-improvement.ts";

export interface EvolutionObservation { clusters:FailureCluster[]; history:EvolutionRecord[]; relevantHistory:EvolutionRecord[]; suggestions:Array<{hypothesis:EvolutionHypothesis;proposal:EvolutionProposal}>; }

export interface EvolutionBinding { modelConfigDigest:string; runtimeDigest:string; }

export function observeEvolution(
 episodes:readonly EpisodeOutcome[],
 query="",
 home?:string,
 binding?:EvolutionBinding,
 research:readonly ResearchEvidence[]=[],
):EvolutionObservation {
 const clusters=clusterSignals(episodes.flatMap(signalsFromEpisode));
 const allHistory=readEvolutionLedger(home);
 const history=binding
  ? allHistory.filter(record=>!record.lab || (
   record.lab.modelConfigDigest===binding.modelConfigDigest &&
   record.lab.runtimeDigest===binding.runtimeDigest
  ))
  : allHistory;
 const policy=regularizationPolicy(history.length);
 const suggestions=clusters.slice(0,5).map(cluster=>{
  const matching=research.filter(item=>item.mechanisms.some(mechanism=>cluster.key.toLowerCase().includes(mechanism.toLowerCase()) || cluster.evidence.some(e=>e.toLowerCase().includes(mechanism.toLowerCase())))).slice(0,3);
  const mechanism=matching.length
   ? `Synthesize observed ${cluster.kind} mechanism behind ${cluster.key} with external mechanisms: ${matching.flatMap(item=>item.mechanisms).slice(0,4).join(", ")}`
   : `Repeated ${cluster.kind} mechanism behind ${cluster.key}`;
  const hypothesis={...makeHypothesis(cluster,mechanism,`reduce recurrence of ${cluster.key}`,`reject if held-out recurrence or regression does not improve`),origin:matching.length?"synthesized" as const:"internal" as const,...(matching.length?{research:matching}:{})};
  return {hypothesis,proposal:proposalForHypothesis(hypothesis,cluster)};
 }).filter(({proposal})=>criticProposal(proposal,policy,history).accepted);
 return {clusters,history,relevantHistory:evolutionMemory(query||clusters.map(c=>c.key).join(" "),history),suggestions};
}