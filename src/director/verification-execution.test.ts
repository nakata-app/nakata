import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { makeAgentRunner } from "../agent/subagent.ts";
import { observingProviderFixture, observedReport } from "../agent/verification-test-fixture.ts";
import { SwarmQueue } from "../swarm/queue.ts";
import { startSwarm, swarmStatus, waitForSwarmNotifications, cancelSessionSwarms, resumeSwarm } from "../swarm/runtime.ts";
import { createRuntime } from "./runtime.ts";
import { ToolRegistry } from "../tools/registry.ts";
import { makeDispatchFleet } from "./fleet.ts";
import { runZeus } from "./zeus.ts";

for (const path of ["Workflow", "Fleet", "Swarm", "Zeus"] as const) {
 for (const scenario of ["real-read", "fabricated", "failed-read", "failed-command"] as const) {
  test(`${path}: ${scenario} is accepted only for real successful execution`, async () => {
   const fixture=observingProviderFixture({fabricate:scenario==="fabricated",missing:scenario==="failed-read",failedCommand:scenario==="failed-command"});
   let executions=0;
   const registry=new ToolRegistry();
   for (const actual of fixture.registry.all()) registry.register({...actual,async execute(input,context){executions++;return actual.execute(input,context);}});
   const label=`proof-${randomUUID()}`;
   let accepted=false;
   let failure="";
   try {
    if(path==="Workflow") {
     const runtime=createRuntime({provider:fixture.provider,model:fixture.provider.model,maxTokens:512,baseRegistry:registry,baseCtx:fixture.context});
     try { await runtime.agent("Read the fixture",{profile:"verifier"});accepted=true; }
     catch(error){failure=String(error);}
     expect(runtime.getCache().size).toBe(0);
    } else if(path==="Fleet") {
     const dispatch=makeDispatchFleet({provider:fixture.provider,workerModel:fixture.provider.model,maxTokens:512,baseRegistry:registry,baseCtx:fixture.context});
     const result=await dispatch("Read the fixture");
     accepted=!result.isError;failure=result.content;
     expect(result.content).toContain(accepted?"Outcome: completed":"verification_failed");
    } else if(path==="Zeus") {
     const result=await runZeus({type:"verifier",task:"Read the fixture"},{provider:fixture.provider,model:fixture.provider.model,maxTokens:512,baseRegistry:registry,baseCtx:fixture.context});
     accepted=!result.isError;failure=result.summary;
     expect(Boolean(result.verification)).toBe(accepted);
    } else {
     const runner=makeAgentRunner({provider:fixture.provider,model:fixture.provider.model,maxTokens:512,baseRegistry:registry,baseCtx:fixture.context,buildSystemPrompt:async()=>"Observe only the fixture",maxTurns:4});
     const id=startSwarm({...fixture.context,swarmSessionId:label,spawnAgent:runner.spawn},[{title:"Verify: fixture",prompt:"Read the fixture",success:"Read the real fixture",readOnly:false,role:"verifier"}]);
     while(swarmStatus(fixture.cwd,label,id).status==="running")await waitForSwarmNotifications(fixture.cwd,label);
     const result=swarmStatus(fixture.cwd,label,id);
     accepted=result.status==="completed";failure=JSON.stringify(result);
     expect(result.aggregates.verification.passed).toBe(accepted?1:0);
    }
    expect(accepted).toBe(scenario==="real-read");
    expect(executions).toBe(scenario==="fabricated"?0:1);
    if(scenario!=="real-read")expect(failure.length).toBeGreaterThan(0);
    expect(readFileSync(fixture.file,"utf8")).toBe("Actual read fixture content\n");
   } finally {await cancelSessionSwarms(fixture.cwd,label);fixture.close();}
  },10_000);
 }
}

test("Swarm refuses legacy verifier replay even if its stored prose declares pass",async()=>{
 const fixture=observingProviderFixture();
 const session="legacy-verifier",runId=randomUUID();
 const path=join(fixture.cwd,".svelka","swarm",createHash("sha256").update(session).digest("hex"),`${runId}.db`);
 let calls=0;
 const queue=new SwarmQueue(path);
 const task={title:"Verify: stale",prompt:"verify",success:"observed",readOnly:false,role:"verifier"};
 const id=queue.add(task.title,JSON.stringify(task),0,1);
 queue.claim("old");queue.complete("old",id,`SVELKA_EVIDENCE: ${JSON.stringify(observedReport("receipt:forged-from-another-run"))}`);
 queue.close();
 try {
  expect(()=>resumeSwarm({...fixture.context,swarmSessionId:session,spawnAgent:async()=>{calls++;return {content:"not reached"};}},runId)).toThrow("Legacy verifier");
  expect(calls).toBe(0);
 }finally{fixture.close();}
});
