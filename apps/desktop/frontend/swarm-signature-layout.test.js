import {test,expect} from "bun:test";
import {readFileSync} from "node:fs";
import {signatureGraphLayout} from "./swarm-signature-layout.js";
import {signatureAgentStatus,signatureAgentSummary,signatureVerificationSummary} from "./swarm-ui.js";
import {createSwarm,recordBuilderCandidate,recordSwarmReply,pauseSwarm,stopSwarm} from "./swarm-engine.js";
test("Signature architecture places all agents inside a bounded SVG",()=>{
 for(const n of [0,1,2,3,4,5,8,12,16]){
   const agents=Array.from({length:n},(_,i)=>({id:`agent-${i+1}`}));
   const layout=signatureGraphLayout(agents);
   expect(layout.nodes.length).toBe(n);
   expect(layout.controller.y+layout.controller.height).toBeLessThan(layout.gate.y);
   expect(layout.gate.y+layout.gate.height).toBeLessThan(layout.height);
   for(const node of layout.nodes){
     expect(node.x-node.width/2).toBeGreaterThanOrEqual(0);
     expect(node.x+node.width/2).toBeLessThanOrEqual(layout.width);
     expect(node.y-node.height/2).toBeGreaterThan(layout.controller.y+layout.controller.height);
     expect(node.y+node.height/2).toBeLessThan(layout.gate.y);
   }
   for(let i=0;i<layout.nodes.length;i++)for(let j=i+1;j<layout.nodes.length;j++){
     const a=layout.nodes[i],b=layout.nodes[j];
     expect(Math.abs(a.x-b.x)>=a.width||Math.abs(a.y-b.y)>=a.height).toBe(true);
   }
 }
});
test("Signature rendering layout is deterministic and stable across rerenders",()=>{
 const a=[{id:"a"},{id:"b"},{id:"c"},{id:"d"},{id:"e"}];
 expect(signatureGraphLayout(a)).toEqual(signatureGraphLayout(a));
 expect(signatureGraphLayout(a).nodes.map(x=>x.id)).toEqual(a.map(x=>x.id));
});

test("Signature architecture stays centered and separated as agent rows grow",()=>{
 let previousHeight=0;
 for(let count=0;count<=48;count++){
   const agents=Array.from({length:count},(_,i)=>({id:`agent-${i}`}));
   const layout=signatureGraphLayout(agents);
   expect(layout.width).toBe(1000);
   expect(layout.height).toBeGreaterThanOrEqual(previousHeight);
   previousHeight=layout.height;
   expect(layout.controller.x+layout.controller.width/2).toBe(layout.width/2);
   expect(layout.gate.x+layout.gate.width/2).toBe(layout.width/2);
   expect(layout.nodes.map(node=>node.id)).toEqual(agents.map(agent=>agent.id));
   const rows=new Map();
   for(const node of layout.nodes){
     expect([node.x,node.y,node.width,node.height].every(Number.isFinite)).toBe(true);
     expect(node.y-node.height/2).toBeGreaterThan(layout.controller.y+layout.controller.height);
     expect(node.y+node.height/2).toBeLessThan(layout.gate.y);
     const row=rows.get(node.y)??[];
     row.push(node);
     rows.set(node.y,row);
   }
   for(const row of rows.values()){
     expect(row.reduce((sum,node)=>sum+node.x,0)/row.length).toBe(layout.width/2);
     for(let i=1;i<row.length;i++){
       expect(row[i].x-row[i-1].x).toBeGreaterThanOrEqual(row[i].width);
     }
   }
 }
});

test("short final SVG rows remain centered under Nakata Controller",()=>{
 const layout=signatureGraphLayout(Array.from({length:5},(_,i)=>({id:String(i)})));
 expect(layout.nodes[3].x+layout.nodes[4].x).toBe(1000);
 expect(layout.nodes[3].y).toBe(layout.nodes[4].y);
});

test("Signature agent labels describe recorded replies and pending assignments",()=>{
 expect(signatureAgentSummary({messageCount:0},true)).toBe("Queued · 0 replies");
 expect(signatureAgentSummary({messageCount:0},false)).toBe("No reply · 0 replies");
 expect(signatureAgentSummary({messageCount:1},false)).toBe("Responded · 1 reply");
 expect(signatureAgentSummary({messageCount:2},true)).toBe("Queued · 2 replies");
 expect(signatureAgentSummary({messageCount:2},true,"paused")).toBe("Paused · 2 replies");
 expect(signatureAgentStatus({messageCount:0},false,"running")).toBe("No reply");
});

test("Signature verification labels follow actual candidate review without claiming a pass",()=>{
 expect(signatureVerificationSummary(null)).toBe("No mission · unverified");
 let state=createSwarm("Review a staged improvement",{builderEnabled:true,maxAgents:6});
 expect(signatureVerificationSummary(state)).toBe("No candidate · unverified");
 state=recordBuilderCandidate(state,"agent-4",{stored:true,path:"src/evolution-candidate/probe.ts",candidateId:"artifact_1",bytes:10});
 expect(signatureVerificationSummary(state)).toBe("Staged · unverified");
 state=recordSwarmReply(state,"agent-4","BUILDER_FILE: src/evolution-candidate/probe.ts\nBUILDER_SOURCE_START\nexport const probe = 1;\nBUILDER_SOURCE_END");
 expect(signatureVerificationSummary(state)).toBe("Tester pending · unverified");
 expect(signatureVerificationSummary(pauseSwarm(state))).toBe("Tester paused · unverified");
 expect(signatureVerificationSummary(stopSwarm(state))).toBe("Tester interrupted · unverified");
 const tester=state.queue.find(job=>job.reviewStage==="tester");
 state=recordSwarmReply(state,tester.agentId,"NOT_EXECUTED: no trusted test receipt exists.");
 expect(signatureVerificationSummary(state)).toBe("Reviewer pending · unverified");
 const reviewer=state.queue.find(job=>job.reviewStage==="reviewer");
 state=recordSwarmReply(state,reviewer.agentId,"Review found no independent execution evidence.");
 expect(signatureVerificationSummary(state)).toBe("Review reported · unverified");
 let blocked=createSwarm("Review with a full agent budget",{builderEnabled:true,maxAgents:4});
 blocked=recordBuilderCandidate(blocked,"agent-4",{stored:true,path:"src/evolution-candidate/probe.ts",candidateId:"artifact_2",bytes:10});
 blocked=recordSwarmReply(blocked,"agent-4","A staged source candidate needs a tester.");
 expect(signatureVerificationSummary(blocked)).toBe("Tester blocked · unverified");
});

test("Signature network scales its full SVG into narrow panels",()=>{
 const html=readFileSync(new URL("./index.html",import.meta.url),"utf8");
 const css=readFileSync(new URL("./focus-studio.css",import.meta.url),"utf8");
 expect(html).toContain('<div class="swarm-network-stage"><svg id="swarm-network"');
 expect(css).toContain("html.minimal.ui-signature .swarm-network-stage { overflow-x:auto; }");
 const graph=css.split("html.minimal.ui-signature #swarm-network.signature-architecture {")[1].split("}")[0];
 for(const declaration of ["width:100%;","min-width:0;","height:auto;","min-height:0;","max-height:none;","box-sizing:border-box;"]){
   expect(graph).toContain(declaration);
 }
 expect(css).toContain("@media(max-width:1220px){\n html.minimal.ui-signature .swarm-columns {grid-template-columns:minmax(0,1fr);}");
 for(const count of [0,1,3,5,7,16,48]){
   const layout=signatureGraphLayout(Array.from({length:count},(_,i)=>({id:String(i)})));
   for(const panelWidth of [240,320,520,800,1000,1440]){
     const scale=panelWidth/layout.width;
     expect(layout.height*scale).toBeGreaterThan(0);
     for(const rect of [layout.controller,layout.gate,...layout.nodes]){
       const left=(rect===layout.controller||rect===layout.gate?rect.x:rect.x-rect.width/2)*scale;
       const right=left+rect.width*scale;
       expect(left).toBeGreaterThanOrEqual(0);
       expect(right).toBeLessThanOrEqual(panelWidth);
     }
   }
 }
});
