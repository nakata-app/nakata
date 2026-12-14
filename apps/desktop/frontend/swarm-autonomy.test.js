import { describe,test,expect } from "bun:test";
import { nextQueuedAgent,chatgptConversationUrl,responseTracker,boundedAutoConfig,canSendToCleanComposer,userMessageMatchesAssignment,assistantCountBeforeCurrentUser,swarmMessageFingerprint, handoffMatchesConversation, canRecoverPendingRoute } from "./swarm-autonomy.js";
import { createSwarm, recordSwarmReply, pauseSwarm, stopSwarm } from "./swarm-engine.js";

describe("ChatGPT WEB swarm autonomy controls",()=>{
  test("selects only a genuinely queued task in running swarms",()=>{
    let s=createSwarm("Test a bug");
    expect(nextQueuedAgent(s)).toBe("agent-1");
    s=recordSwarmReply(s,"agent-1","first");
    expect(nextQueuedAgent(s)).toBe("agent-2");
    expect(nextQueuedAgent(pauseSwarm(s))).toBeNull();
    expect(nextQueuedAgent(stopSwarm(s))).toBeNull();
  });
  test("only actual chatgpt conversation URLs are persisted",()=>{
    expect(chatgptConversationUrl("https://chatgpt.com/c/abc-123?utm=x")).toBe("https://chatgpt.com/c/abc-123");
    expect(chatgptConversationUrl("https://chatgpt.com/")).toBe("");
    expect(chatgptConversationUrl("https://chatgpt.com.evil.test/c/xyz")).toBe("");
    expect(chatgptConversationUrl("javascript:alert(1)")).toBe("");
  });
  test("does not accept streaming, old messages, or one-frame responses",()=>{
    const next=responseTracker(2);
    const p=(count,last,stop=false)=>({kind:"probe",count,last,stop});
    expect(next(p(2,"existing"))).toBeNull();
    expect(next(p(3,"half",true))).toBeNull();
    expect(next(p(3,"half"))).toBeNull();
    expect(next(p(3,"half"))).toBeNull();
    expect(next(p(3,"complete"))).toBeNull();
    expect(next(p(3,"complete"))).toBeNull();
    expect(next(p(3,"complete"))).toBe("complete");
  });
  test("never submits a duplicate when WEB has an unsent draft",()=>{
    const ready={kind:"probe",ready:true,stop:false,draftSize:0};
    expect(canSendToCleanComposer(ready)).toBe(true);
    expect(canSendToCleanComposer({...ready,draftSize:12})).toBe(false);
    expect(canSendToCleanComposer({...ready,draftSize:undefined})).toBe(false);
    expect(canSendToCleanComposer({...ready,stop:true})).toBe(false);
    expect(canSendToCleanComposer({...ready,ready:false})).toBe(false);
    expect(canSendToCleanComposer({...ready,kind:"sent"})).toBe(false);
  });
  test("reconciles submitted ChatGPT conversation turns across page navigation",()=>{
    const assignment="You are Architect, an independent agent in a Nakata collective workspace.\nMISSION: safe reviewer.";
    const probe={kind:"probe",ready:true,stop:false,count:1,postUserReplies:1,
      lastUserFingerprint:swarmMessageFingerprint(assignment)};
    expect(userMessageMatchesAssignment(probe,assignment)).toBe(true);
    expect(assistantCountBeforeCurrentUser(probe,3)).toBe(0);
    expect(userMessageMatchesAssignment({...probe,lastUserFingerprint:swarmMessageFingerprint("Unrelated request")},assignment)).toBe(false);
    expect(userMessageMatchesAssignment({...probe,lastUserPrefix:assignment.slice(0,80),lastUserFingerprint:swarmMessageFingerprint(assignment+" DIFFERENT TASK")},assignment)).toBe(false);
    expect(swarmMessageFingerprint("a  b\nc")).toBe(swarmMessageFingerprint("a b c"));
    expect(userMessageMatchesAssignment({...probe,kind:"error"},assignment)).toBe(false);
    expect(assistantCountBeforeCurrentUser({...probe,postUserReplies:9},3)).toBe(3);
  });
  test("rejects a matching user prompt in the wrong ChatGPT conversation",()=>{
    const assignment="Independent Builder task with an explicit unique evidence packet.";
    const probe={kind:"probe",url:"https://chatgpt.com/c/wrong",lastUserFingerprint:swarmMessageFingerprint(assignment)};
    expect(handoffMatchesConversation(probe,assignment,"https://chatgpt.com/c/expected")).toBe(false);
    expect(handoffMatchesConversation({...probe,url:"https://chatgpt.com/c/expected?noise=1"},assignment,"https://chatgpt.com/c/expected/")).toBe(true);
    expect(handoffMatchesConversation({...probe,url:"https://example.com/c/expected"},assignment,"")).toBe(false);
  });
  test("pending sends may recover only in an explicitly linked conversation",()=>{
    const probe={kind:"probe",url:"https://chatgpt.com/c/right"};
    const pending={agentId:"agent-1",targetConversation:"https://chatgpt.com/c/right"};
    expect(canRecoverPendingRoute(probe,pending)).toBe(true);
    expect(canRecoverPendingRoute({...probe,url:"https://chatgpt.com/c/other"},pending)).toBe(false);
    expect(canRecoverPendingRoute(probe,{agentId:"agent-1",targetConversation:""})).toBe(false);
    expect(canRecoverPendingRoute(probe,{agentId:"agent-1",targetConversation:""},"https://chatgpt.com/c/right")).toBe(true);
  });
  test("response polling never accepts a stable reply from another route or task",()=>{
    const assignment="Builder reply must be reviewed before it is staged for tests.";
    const conversation="https://chatgpt.com/c/expected";
    const tracker=responseTracker(0,{conversation,assignment});
    const good={kind:"probe",url:conversation,count:1,postUserReplies:1,
      lastUserFingerprint:swarmMessageFingerprint(assignment),last:"verified answer",stop:false};
    for(let i=0;i<3;i++)expect(tracker({...good,url:"https://chatgpt.com/c/wrong"})).toBeNull();
    for(let i=0;i<3;i++)expect(tracker({...good,lastUserFingerprint:"wrong"})).toBeNull();
    for(let i=0;i<3;i++)expect(tracker({...good,postUserReplies:0})).toBeNull();
    expect(tracker(good)).toBeNull();
    expect(tracker(good)).toBeNull();
    expect(tracker(good)).toBe("verified answer");
  });
  test("uses a generous conversation budget but capped overall runtime",()=>{
    expect(boundedAutoConfig({maxMessages:120}).maxMessages).toBe(120);
    expect(boundedAutoConfig({maxMessages:999}).maxMessages).toBe(500);
    expect(boundedAutoConfig({}).maxRuntimeMs).toBeLessThan(60*60*1000);
    expect(boundedAutoConfig({maxRuntimeMinutes:330}).maxRuntimeMs).toBe(330*60*1000);
    expect(boundedAutoConfig({maxRuntimeMinutes:900}).maxRuntimeMs).toBe(360*60*1000);
    expect(boundedAutoConfig({maxRuntimeMinutes:330}).maxAgentWaitMs).toBe(480000);
  });
});
