/**
 * Explicit, bounded LIVE experiment: real Claude developers and independent
 * reviewers, executable task-specific proofs, Red Team and native Mnemonics.
 * Everything runs in disposable/isolated Git worktrees. Never deploys or
 * auto-promotes patches into the user's current repository.
 *
 * Usage: bun scripts/verify-rsi-evidence-live.ts --run
 */
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { type ProcessRunner, runDevelopmentProcess } from "../src/harness/development-loop.ts";
import { runRsiEvidenceCycle } from "../src/harness/rsi-cycle.ts";

if (!process.argv.includes("--run")) throw Error("Explicit --run is required for live model calls.");
const id = randomUUID().slice(0, 12);
const home = join(homedir(), ".nakata", "rsi-oauth-20261011");
const root = mkdtempSync(join(tmpdir(), "nakata-rsi-agent-live-"));
const store = join(home, "mnemonics-rsi-fixture", id);
mkdirSync(store, {recursive:true,mode:0o700});
// Profile isolation not needed; use default runtime
delete process.env.SVELKA_PROFILE;
const git = (args: string[]) => execFileSync("git", ["-C",root,...args], {encoding:"utf8",timeout:5000,stdio:["ignore","pipe","pipe"]}).trim();
git(["init"]);git(["config","user.name","RSI Experiment"]);git(["config","user.email","rsi@example.test"]);
writeFileSync(join(root,".gitignore"),".svelka/\nnode_modules/\n");
writeFileSync(join(root,"package.json"),`${JSON.stringify({name:"rsi-fixture",private:true,type:"module"},null,2)}\n`);
mkdirSync(join(root,"src"),{recursive:true});
writeFileSync(join(root,"src/math.ts"),"export function add(a: number, b: number): number { return a + b; }\n");
writeFileSync(join(root,"sanity.test.ts"),'import {test,expect} from "bun:test";\nimport {add} from "./src/math.ts";\ntest("baseline addition",()=>expect(add(2,3)).toBe(5));\n');
writeFileSync(join(root,"proof-multiply.test.ts"),'import {test,expect} from "bun:test";\nimport {multiply} from "./src/math.ts";\ntest("multiply independently",()=>{expect(multiply(6,7)).toBe(42);expect(multiply(-3,2)).toBe(-6);});\n');
writeFileSync(join(root,"proof-absolute.test.ts"),'import {test,expect} from "bun:test";\nimport {absoluteValue} from "./src/math.ts";\ntest("absolute independently",()=>{expect(absoluteValue(-12)).toBe(12);expect(absoluteValue(9)).toBe(9);});\n');
writeFileSync(join(root,"SELF_IMPROVING.md"),
`# Isolated RSI experiment\n\n\`\`\`json\n${JSON.stringify({
 checks:["bun test sanity.test.ts"],maxRounds:1,maxTurns:20,timeoutMs:800000
})}\n\`\`\`\n\nAll changes stay in isolated candidates. Never modify the tests.\n`);
git(["add","."]);git(["commit","-m","RSI isolated baseline"]);
const server=createServer();
await new Promise<void>((ok,no)=>{server.once("error",no);server.listen(0,"127.0.0.1",ok);});
const port=(server.address() as {port:number}).port;
await new Promise<void>((ok,no)=>server.close(error=>error?no(error):ok()));
const url=`http://127.0.0.1:${port}`;
const child=spawn("mnemonics",["serve","--port",String(port),"--path",store],{
 stdio:["ignore","pipe","pipe"],
 env:{...process.env,HF_HUB_OFFLINE:"1",TRANSFORMERS_OFFLINE:"1",
 MNEMONICS_FASTEMBED_REPAIR:"0",OMP_NUM_THREADS:"1",TOKENIZERS_PARALLELISM:"false"},
});
let daemonLog="";
child.stdout.on("data",chunk=>{daemonLog=(daemonLog+String(chunk)).slice(-2000);});
child.stderr.on("data",chunk=>{daemonLog=(daemonLog+String(chunk)).slice(-2000);});
const closed=new Promise<void>(resolve=>child.once("close",()=>resolve()));
const timer=setTimeout(()=>child.kill("SIGKILL"),45*60_000);
const agentCalls={workers:0,reviewers:0};
const runner: ProcessRunner=async request=>{
 if(request.argv[0]==="/bin/sh")return runDevelopmentProcess(request);
 const review=request.argv.includes("plan");
 if(review)agentCalls.reviewers++;else agentCalls.workers++;
 const prompt=request.argv.at(-1)??"";
 const tools=review?"Read,Grep,Glob":"Read,Edit,Write,Grep,Glob";
 const nakataBin = process.env.NAKATA_BIN || "nakata";
 const workerModel = process.env.NAKATA_WORKER_MODEL || process.env.NAKATA_MODEL || "deepseek-v4.1-flash";
 const reviewerModel = process.env.NAKATA_REVIEWER_MODEL || process.env.NAKATA_MODEL || "deepseek-v4.1-flash";
 const model = review ? reviewerModel : workerModel;
 const appendPrompt = review
  ? "You are an independent read-only reviewer. Return ONLY the JSON object {\"verdict\":\"ACCEPT\"|\"REJECT\",\"reason\":\"...\",\"lesson\":\"...\"} without prose or markdown fences."
  : "Shell commands and test runners are disabled; the orchestrator runs tests centrally after you finish. Modify ONLY src/math.ts. Do NOT touch, create, or reformat any other files (no package.json, no test files). Once you apply the required edit to src/math.ts, immediately end your turn with your final answer.";
 const argv=[nakataBin, "--lean", "--output-format", "json",
  "--model", model, "--max-turns", "20", "--permission-mode", review ? "plan" : "dontAsk",
  "--allowedTools", tools, "--append-system-prompt", appendPrompt, "-p", prompt];
 const result=await runDevelopmentProcess({argv,cwd:request.cwd,env:request.env,signal:request.signal});
 console.log("MODEL_RECEIPT",JSON.stringify({role:review?"reviewer":"developer",exit:result.exitCode,
  aborted:result.aborted,stdoutSize:result.stdout.length,stderrSize:result.stderr.length,
  stderr:result.stderr,stdout:result.stdout.slice(0,500)}));
 return result;
};
console.log("FIXTURE",root,"MNEMONICS",store,"PORT",port);
try {
 const until=Date.now()+15000;
 while(true){
  try{
   const response=await fetch(`${url}/health`,{signal:AbortSignal.timeout(800)});
   if(response.status===200){
    const payload=await response.json().catch(()=>null) as {status?:unknown}|null;
    if(payload?.status==="ok")break;
   }
  }catch{}
  if(child.exitCode!==null||Date.now()>=until)throw Error(`Mnemonics unavailable: ${daemonLog.slice(-500)}`);
  await Bun.sleep(100);
 }
 console.log("MNEMONICS_HEALTH","PASS");
 const receipt=await runRsiEvidenceCycle({
  cwd:root,model:process.env.NAKATA_MODEL || "deepseek-v4.1-flash",home,memoryUrl:url,deadlineMs:30*60_000,
  promoteToCampaign:true,
  tasks:[
   {id:"multiply",goal:"In src/math.ts implement and export function multiply(a: number,b: number): number that returns the numeric product. Do not edit tests, config or other files.",proof:["bun","test","proof-multiply.test.ts"]},
   {id:"absolute",goal:"In src/math.ts implement and export function absoluteValue(n: number): number that returns the absolute value. Do not edit tests, config or other files.",proof:["bun","test","proof-absolute.test.ts"]},
  ],
  runner,onProgress:line=>console.log("PROGRESS",line.slice(0,160)),
 });
 console.log("FINAL_RECEIPT",JSON.stringify({status:receipt.status,reason:receipt.reason,
  tasks:receipt.tasks.map(t=>({id:t.task.id,status:t.status,proof:t.proof?.exitCode,
   redteam:t.redteam?.findings,memory:t.memory?.stored,commit:t.promotedCommit,report:t.reportPath})),
  campaign:receipt.campaign,agentCalls,reportPath:receipt.reportPath}));
 if(receipt.status!=="accepted")process.exitCode=1;
 if(receipt.status==="accepted" && receipt.campaign){
  const test=await runDevelopmentProcess({argv:["bun","test","proof-multiply.test.ts","proof-absolute.test.ts","sanity.test.ts"],
   cwd:receipt.campaign.path,signal:AbortSignal.timeout(25_000)});
  const commits=execFileSync("git",["-C",receipt.campaign.path,"rev-list","--count","HEAD"],{encoding:"utf8"}).trim();
  console.log("CUMULATIVE_PROOF",JSON.stringify({exit:test.exitCode,aborted:test.aborted,
   commitCount:commits,sourceUnchanged:git(["status","--porcelain"])===""}));
  if(test.exitCode!==0 || test.aborted || git(["status","--porcelain"])!=="")
   process.exitCode=2;
 }
}finally{
 clearTimeout(timer);
 child.kill("SIGTERM");
 const hard=setTimeout(()=>child.kill("SIGKILL"),1500);
 try{await closed;}finally{clearTimeout(hard);}
 console.log("FIXTURE_DAEMON_CLOSED",child.exitCode!==null||child.signalCode!==null);
 console.log("ARTIFACTS_RETAINED",root,store);
}
