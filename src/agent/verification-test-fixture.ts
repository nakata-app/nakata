// Test support only: scripted model responses still have to execute the real Read tool.
// Never fabricate successful host receipts or pretend a fixture read ran a test suite.
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LLMProvider } from "../provider/provider.ts";
import type { CompletionEvent, CompletionRequest } from "../types/core.ts";
import type { WorkerEvidence } from "../swarm/evidence.ts";
import { readTool } from "../tools/read.ts";
import { bashTool } from "../tools/bash.ts";
import { ToolRegistry, makeExecuteTool } from "../tools/registry.ts";
import { withVerificationReceipts, type VerificationScope } from "./verification-receipts.ts";

function receiptReference(content: string): string {
 const marker = "SVELKA_TOOL_RECEIPT:";
 const index = content.lastIndexOf(marker);
 if (index < 0) throw new Error("Real tool execution produced no host receipt");
 const value = JSON.parse(content.slice(index + marker.length).trim());
 if (typeof value.reference !== "string") throw new Error("Missing execution reference");
 return value.reference;
}
export function observedReport(reference: string): WorkerEvidence {
 return { summary: "Read the actual fixture", claims: [{ claim: "The fixture file was read in this invocation", evidence: [reference] }], verification: [reference], uncertainties: [], verdict: "pass" };
}
export async function observedFixtureEvidence(scope: VerificationScope | undefined, cwd: string): Promise<{content: string}> {
 if (!scope) throw new Error("Scheduler failed to pass the host observation scope");
 const file = join(cwd, `verification-fixture-${randomUUID()}.txt`);
 writeFileSync(file, "This is a real scheduling-test observation, not a proof that tests passed.\n");
 try {
  const context = { cwd, env: {}, readFileState: new Map() };
  const result = await withVerificationReceipts(scope, call => readTool.execute(call.input, context))({id:randomUUID(),name:"Read",input:{file_path:file}});
  if (result.isError) throw new Error(result.content);
  return {content:`SVELKA_EVIDENCE: ${JSON.stringify(observedReport(receiptReference(result.content)))}`};
 } finally { rmSync(file, {force:true}); }
}

export function observingProviderFixture(options: { missing?: boolean; fabricate?: boolean; failedCommand?: boolean } = {}) {
 const cwd = realpathSync(mkdtempSync(join(tmpdir(), "observing-provider-")));
 const file = join(cwd, "fixture.txt");
 writeFileSync(file, "Actual read fixture content\n");
 let calls = 0;
 let reads = 0;
 const registry = new ToolRegistry(); registry.register(readTool);
 if (options.failedCommand) registry.register(bashTool);
 const context = { cwd, env: {}, readFileState: new Map() };
 const provider: LLMProvider = {
  type:"custom",model:"receipt-fixture",
  async *complete(request: CompletionRequest): AsyncGenerator<CompletionEvent> {
   calls++;
   const last = request.messages.at(-1);
   if (request.systemPrompt.includes("You are a task router")) {
    yield {type:"text",content:JSON.stringify([{type:"verifier",task:"Read the fixture"}])};
    yield {type:"done",stopReason:"stop"}; return;
   }
   if (options.fabricate) {
    yield {type:"text",content:`SVELKA_EVIDENCE: ${JSON.stringify(observedReport("receipt:made-up"))}`};
    yield {type:"done",stopReason:"stop"}; return;
   }
   if (last?.type !== "tool_result") {
    reads++;
    yield {type:"tool_call",toolCall: options.failedCommand
     ? {id:randomUUID(),name:"Bash",input:{command:"exit 17",timeout:1000}}
     : {id:randomUUID(),name:"Read",input:{file_path: options.missing ? join(cwd,"nonexistent.txt") : file}}};
    yield {type:"done",stopReason:"tool_calls"}; return;
   }
   const ref = receiptReference(last.content);
   yield {type:"text",content:`SVELKA_EVIDENCE: ${JSON.stringify(observedReport(ref))}`};
   yield {type:"done",stopReason:"stop"};
  },
  async completeSync(){return "";}, async healthCheck(){return true;}, async listModels(){return ["receipt-fixture"];},
 };
 return {cwd,file,provider,registry,context,calls:()=>calls,reads:()=>reads,execute:makeExecuteTool(registry,context),close:()=>rmSync(cwd,{recursive:true,force:true})};
}
