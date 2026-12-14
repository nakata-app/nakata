import {describe,test,expect} from 'bun:test';
import {parseBuilderArtifact,canStageBuilder} from './swarm-builder.js';
import {createSwarm,activeSwarmPrompt,recordBuilderCandidate,recordSwarmReply,addSwarmAgent,swarmReport} from './swarm-engine.js';
const good=`Hypothesis: cache a safe lookup.\nBUILDER_FILE: src/evolution-candidate/cache_lookup.ts\nBUILDER_SOURCE_START\nexport function safeLookup(items, key) {\n  return items.find(item => item.key === key) ?? null;\n}\nBUILDER_SOURCE_END\nMeasure misses on frozen fixtures.`;
describe('one authorized staged Builder',()=>{
 test('only explicitly enabled mission adds writable Builder',()=>{
  const basic=createSwarm('Improve harness');
  expect(basic.agents).toHaveLength(3);
  expect(()=>addSwarmAgent(basic,'builder')).toThrow(/permission/);
  const s=createSwarm('Improve harness',{builderEnabled:true,maxAgents:5});
  expect(s.agents.map(a=>a.role)).toEqual(['architect','reviewer','explorer','builder']);
  expect(s.builderEnabled).toBe(true);
  expect(canStageBuilder(s,'agent-4')).toBe(true);
  expect(canStageBuilder(s,'agent-1')).toBe(false);
  expect(()=>addSwarmAgent(s,'builder')).toThrow(/Only one Builder/);
  expect(activeSwarmPrompt(s,'agent-4')).toContain('BUILDER_SOURCE_START');
  expect(activeSwarmPrompt(s,'agent-1')).toContain('analysis-only');
 });
 test('valid full source block and restricted paths',()=>{
  expect(parseBuilderArtifact(good).path).toBe('src/evolution-candidate/cache_lookup.ts');
  expect(parseBuilderArtifact(good).source).toContain('export function safeLookup');
  const fenced=good.replace('export function safeLookup(items, key)', '```\nexport function safeLookup(items, key)').replace('}\nBUILDER_SOURCE_END','}\n```\nBUILDER_SOURCE_END');
  expect(parseBuilderArtifact(fenced).source).toContain('export function safeLookup');
  expect(parseBuilderArtifact(fenced).source).not.toContain('```');
  for(const path of ['../../etc/passwd','src/evolution-lab/control.ts','src/evolution-candidate/../../bad.ts','src/evolution-candidate/bad.sh']){
    expect(()=>parseBuilderArtifact(good.replace('src/evolution-candidate/cache_lookup.ts',path))).toThrow();
  }
  expect(()=>parseBuilderArtifact(good+ '\nBUILDER_SOURCE_START')).toThrow();
 });
 test('staged candidate gets independent Tester then Reviewer, never auto-promotion',()=>{
  let s=createSwarm('Improve harness safely',{builderEnabled:true,maxAgents:6,maxMessages:24});
  s=recordBuilderCandidate(s,'agent-4',{stored:true,path:'src/evolution-candidate/cache_lookup.ts',candidateId:'artifact_8',bytes:91});
  s=recordSwarmReply(s,'agent-4',good);
  const testerTask=s.queue[0];
  expect(testerTask.reviewStage).toBe('tester');
  expect(testerTask.candidateId).toBe('artifact_8');
  expect(s.agents.find(a=>a.id===testerTask.agentId)?.role).toBe('tester');
  expect(testerTask.reason).toContain('NOT_EXECUTED');
  expect(s.candidates[0].status).toBe('tester-pending');
  s=recordSwarmReply(s,testerTask.agentId,'NOT_EXECUTED: reproducible fixture required. Propose regression and adversarial tests.');
  expect(s.candidates[0].status).toBe('reviewer-pending');
  const reviewerTask=s.queue[0];
  expect(reviewerTask.reviewStage).toBe('reviewer');
  expect(s.agents.find(a=>a.id===reviewerTask.agentId)?.role).toBe('reviewer');
  s=recordSwarmReply(s,reviewerTask.agentId,'REVIEW: no actual execution receipt exists; reject promotion.');
  expect(s.candidates[0].status).toBe('reviewed-unverified');
  expect(s.candidates[0].testMessageId).toBeTruthy();
  expect(s.candidates[0].reviewMessageId).toBeTruthy();
  expect(s.verification).toBe('unverified');
  expect(swarmReport(s)).toContain('reviewed-unverified');
  expect(s.queue.some(q=>q.candidateId==='artifact_8')).toBe(false);
 });
 test('a full agent budget blocks candidate verification, not silently skips the Tester',()=>{
  let s=createSwarm('Guard bounded candidate evaluation',{builderEnabled:true,maxAgents:4,maxMessages:24});
  s=recordBuilderCandidate(s,'agent-4',{stored:true,path:'src/evolution-candidate/cache_lookup.ts',candidateId:'artifact_9',bytes:91});
  s=recordSwarmReply(s,'agent-4',good);
  expect(s.candidates[0].status).toBe('blocked-no-tester');
  expect(s.verification).toBe('unverified');
  expect(s.queue.some(q=>q.reviewStage==='reviewer')).toBe(false);
 });
 test('only confirmed isolated artifact receipts count, never as verified improvement',()=>{
  let s=createSwarm('Improve harness',{builderEnabled:true});
  expect(()=>recordBuilderCandidate(s,'agent-1',{stored:true,path:'x',candidateId:'1'})).toThrow();
  expect(()=>recordBuilderCandidate(s,'agent-4',{stored:false,path:'x',candidateId:'1'})).toThrow();
  s=recordBuilderCandidate(s,'agent-4',{stored:true,path:'src/evolution-candidate/cache_lookup.ts',candidateId:'artifact_4',bytes:91});
  s=recordSwarmReply(s,'agent-4',good);
  expect(s.candidates).toHaveLength(1);
  expect(s.candidates[0].status).toBe('tester-pending');
  expect(s.verification).toBe('unverified');
  expect(activeSwarmPrompt(s,'agent-1')).toContain('BUILDER_SOURCE_START');
 });
});
