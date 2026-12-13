import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { readTool } from "../tools/read.ts";
import { bashTool } from "../tools/bash.ts";
import { makeExecuteTool, ToolRegistry } from "../tools/registry.ts";
import type { ToolContext } from "../tools/types.ts";
import type { WorkerEvidence } from "../swarm/evidence.ts";
import { attestVerificationEvidence, closeVerificationScope, createVerificationScope, isVerificationAttestation, trackVerificationRunner, withVerificationReceipts, type VerificationScope } from "./verification-receipts.ts";

function fixture() {
 const cwd = realpathSync(mkdtempSync(join(tmpdir(), "verification-receipts-")));
 const file = join(cwd, "observed.txt"); writeFileSync(file, "genuine disk observation\n");
 const registry = new ToolRegistry(); registry.register(readTool); registry.register(bashTool);
 const ctx: ToolContext = { cwd, env: {PATH:process.env.PATH ?? ""}, readFileState: new Map() };
 return { cwd, file, ctx, execute: makeExecuteTool(registry, ctx), close: () => rmSync(cwd,{recursive:true,force:true}) };
}
function reference(content: string): string {
 return JSON.parse(content.slice(content.lastIndexOf("SVELKA_TOOL_RECEIPT:") + "SVELKA_TOOL_RECEIPT:".length).trim()).reference;
}
function evidence(ref: string): WorkerEvidence {
 return { summary:"Observed fixture", claims:[{claim:"The fixture was read",evidence:[ref]}], verification:[ref], uncertainties:[], verdict:"pass" };
}

test("real file execution issues a bound, immutable, single-use host attestation", async () => {
 const f=fixture(); const scope=createVerificationScope();
 try {
  const input={file_path:f.file};
  const result=await withVerificationReceipts(scope,f.execute)({id:"r",name:"Read",input});
  expect(result.content).toContain("genuine disk observation");
  expect(f.ctx.readFileState.has(f.file)).toBe(true);
  const report=evidence(reference(result.content));
  const attestation=attestVerificationEvidence(report,scope);
  expect(isVerificationAttestation(attestation,report)).toBe(true);
  expect(attestation.receipts[0]?.inputSha256).toBe(createHash("sha256").update(JSON.stringify(input)).digest("hex"));
  expect(attestation.receipts[0]?.tool).toBe("Read");
  expect(Object.isFrozen(attestation)).toBe(true);
  expect(isVerificationAttestation(JSON.parse(JSON.stringify(attestation)),report)).toBe(false);
  expect(isVerificationAttestation(attestation,{...report,summary:"substituted report"})).toBe(false);
  expect(()=>attestVerificationEvidence(report,scope)).toThrow("closed");
 } finally {f.close();}
});

test("forged host objects and fabricated receipt strings are refused", () => {
 expect(()=>attestVerificationEvidence(evidence("receipt:invented"),{} as VerificationScope)).toThrow("host-observed");
 expect(()=>attestVerificationEvidence(evidence("receipt:invented"),createVerificationScope())).toThrow("not observed");
});

test("successful reads cannot legitimize a forged second evidence reference", async()=>{
 const f=fixture(),scope=createVerificationScope();
 try {
  const result=await withVerificationReceipts(scope,f.execute)({id:"r",name:"Read",input:{file_path:f.file}});
  const report=evidence(reference(result.content)); report.claims[0]!.evidence.push("missing-file.ts:999");
  expect(()=>attestVerificationEvidence(report,scope)).toThrow("not observed");
 }finally{f.close();}
});

test("receipt replay across concurrent scopes is refused", async()=>{
 const f=fixture(),a=createVerificationScope(),b=createVerificationScope();
 try {
  const result=await withVerificationReceipts(a,f.execute)({id:"r",name:"Read",input:{file_path:f.file}});
  expect(()=>attestVerificationEvidence(evidence(reference(result.content)),b)).toThrow("not observed");
  expect(isVerificationAttestation(attestVerificationEvidence(evidence(reference(result.content)),a))).toBe(true);
 }finally{f.close();}
});

test("a real failed command followed by a successful file read cannot be hidden", async()=>{
 const f=fixture(),scope=createVerificationScope(),run=withVerificationReceipts(scope,f.execute);
 try {
  const failure=await run({id:"bad",name:"Bash",input:{command:"exit 17",timeout:1000}});
  expect(failure.isError).toBe(true);
  const success=await run({id:"read",name:"Read",input:{file_path:f.file}});
  expect(()=>attestVerificationEvidence(evidence(reference(success.content)),scope)).toThrow("failed or denied");
 }finally{f.close();}
});

test("a nonexistent-file observation cannot be promoted to pass",async()=>{
 const f=fixture(),scope=createVerificationScope();
 try {
  const failure=await withVerificationReceipts(scope,f.execute)({id:"missing",name:"Read",input:{file_path:join(f.cwd,"absent")}});
  expect(failure.isError).toBe(true);
  expect(()=>attestVerificationEvidence(evidence(reference(failure.content)),scope)).toThrow("failed or denied");
 }finally{f.close();}
});

test("permission denial poisons the verifier even when a later check succeeds",async()=>{
 const f=fixture(),scope=createVerificationScope();
 try {
  const runner=trackVerificationRunner(scope,{gate:async()=>({approved:false,result:{content:"denied",isError:true}}),exec:f.execute,isConcurrencySafe:()=>false});
  await runner.gate({id:"denied",name:"Read",input:{file_path:f.file}});
  const result=await runner.exec({id:"later",name:"Read",input:{file_path:f.file}});
  expect(()=>attestVerificationEvidence(evidence(reference(result.content)),scope)).toThrow("failed or denied");
 }finally{f.close();}
});

test("pending and late-settling executions never certify success",async()=>{
 const scope=createVerificationScope(); let finish!:(value:{content:string})=>void;
 const pending=withVerificationReceipts(scope,()=>new Promise(resolve=>{finish=resolve;}))({id:"p",name:"Read",input:{}});
 expect(()=>attestVerificationEvidence(evidence("receipt:invented"),scope)).toThrow("pending");
 finish({content:"late"});
 expect((await pending).isError).toBe(true);
});

test("parent abort invalidates already-completed observations",async()=>{
 const f=fixture(),controller=new AbortController(),scope=createVerificationScope(controller.signal);
 try {
  const result=await withVerificationReceipts(scope,f.execute)({id:"r",name:"Read",input:{file_path:f.file}});
  controller.abort();
  expect(()=>attestVerificationEvidence(evidence(reference(result.content)),scope)).toThrow("cancelled");
 }finally{f.close();}
});

test("closed and pre-aborted contexts execute no additional tool",async()=>{
 for(const mode of ["closed","aborted"]){
  const controller=new AbortController(),scope=createVerificationScope(controller.signal);let calls=0;
  if(mode==="closed")closeVerificationScope(scope);else controller.abort();
  const result=await withVerificationReceipts(scope,async()=>{calls++;return {content:"unexpected"};})({id:"x",name:"Read",input:{}});
  expect(result.isError).toBe(true);expect(calls).toBe(0);
 }
});

test("receipt accumulation is bounded and never drops a failed check to pass",async()=>{
 const scope=createVerificationScope();let calls=0;
 const run=withVerificationReceipts(scope,async()=>{calls++;return {content:"bounded fixture"};});
 let last="";
 for(let i=0;i<256;i++)last=(await run({id:`r${i}`,name:"Read",input:{i}})).content;
 const over=await run({id:"over",name:"Read",input:{}});
 expect(over.isError).toBe(true);expect(calls).toBe(256);
 expect(()=>attestVerificationEvidence(evidence(reference(last)),scope)).toThrow("failed or denied");
});
