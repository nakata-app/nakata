/**
 * Opt-in bounded RSI experiment. No daemon, no auto-merge, no deployment.
 *
 * bun scripts/run-rsi-cycle.ts --config /absolute/path/tasks.json --model <model>
 *   -> preview only (zero model calls)
 * bun scripts/run-rsi-cycle.ts --run --config ... --model ... --memory-url http://127.0.0.1:7810
 *   -> at most two sequential isolated development tasks
 *
 * --campaign (with --run) commits only into a new private Git worktree branch.
 * Config example: {"tasks":[{"id":"goal-1","goal":"Fix one specific bug","proof":["bun","test","src/goal-1.test.ts"]}]}
 */
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { deriveRsiTasks, formatBacklogReport } from "../src/harness/rsi-backlog.ts";
import { type RsiTask, runRsiEvidenceCycle, validateRsiTasks } from "../src/harness/rsi-cycle.ts";

interface Flags { run: boolean; campaign: boolean; harness2: boolean; apply: boolean; backlog: boolean; config: string; model: string; cwd: string; memoryUrl: string; deadlineMinutes?: number; rounds?: number; }
const MNEMONICS_PREFLIGHT_TIMEOUT_MS=2_000;

function isTimeout(error: unknown): boolean {
 return error instanceof DOMException && (error.name==="TimeoutError" || error.name==="AbortError");
}

export async function preflightMnemonics(rawUrl: string, fetchImpl: typeof fetch=fetch): Promise<string> {
 let healthUrl: URL;
 try {
  const baseUrl=new URL(rawUrl);
  if(baseUrl.protocol!=="http:" && baseUrl.protocol!=="https:") throw Error("unsupported protocol");
  healthUrl=new URL("/health",baseUrl);
 }catch{
  throw Error("Mnemonics preflight failed: invalid HTTP(S) endpoint.");
 }
 const target=`${healthUrl.origin}/health`;
 let response: Response;
 try{
  response=await fetchImpl(healthUrl,{method:"GET",headers:{accept:"application/json"},
   signal:AbortSignal.timeout(MNEMONICS_PREFLIGHT_TIMEOUT_MS)});
 }catch(error){
  if(isTimeout(error)) throw Error(`Mnemonics preflight timed out after ${MNEMONICS_PREFLIGHT_TIMEOUT_MS} ms (${target}).`);
  throw Error(`Mnemonics preflight could not reach ${target}; connection refused or wrong host/port.`);
 }
 if(response.status!==200) throw Error(`Mnemonics preflight returned HTTP ${response.status} from ${target}; expected 200.`);
 let payload: unknown;
 try{
  payload=await response.json();
 }catch(error){
  if(isTimeout(error)) throw Error(`Mnemonics preflight timed out after ${MNEMONICS_PREFLIGHT_TIMEOUT_MS} ms (${target}).`);
  throw Error(`Mnemonics preflight returned invalid JSON from ${target}; expected status=ok.`);
 }
 if(typeof payload!=="object" || payload===null || (payload as {status?:unknown}).status!=="ok")
  throw Error(`Mnemonics preflight returned an invalid health response from ${target}; expected status=ok.`);
 return target;
}

export function parseRsiCycleFlags(args: string[]): Flags {
 const flags: Flags = { run:false, campaign:false, harness2:false, apply:false, backlog:false, config:"", model:"", cwd:process.cwd(), memoryUrl:"" };
 for(let i=0;i<args.length;i++){
  const flag=args[i];
  if(flag==="--run"){flags.run=true;continue;}
  if(flag==="--campaign"){flags.campaign=true;continue;}
  if(flag==="--harness2"){flags.harness2=true;continue;}
  if(flag==="--apply"){flags.apply=true;continue;}
  if(flag==="--backlog"){flags.backlog=true;continue;}
  if(flag==="--config" || flag==="--model" || flag==="--cwd" || flag==="--memory-url" || flag==="--deadline-minutes" || flag==="--rounds"){
   const value=args[++i];
   if(!value || value.startsWith("--")) throw Error(`Missing value for ${flag}`);
   if(flag==="--config")flags.config=resolve(value);
   else if(flag==="--model")flags.model=value;
   else if(flag==="--cwd")flags.cwd=resolve(value);
   else if(flag==="--deadline-minutes")flags.deadlineMinutes=Number(value);
   else if(flag==="--rounds")flags.rounds=Number(value);
   else flags.memoryUrl=value;
   continue;
  }
  throw Error(`Unknown option ${flag}`);
 }
 if(flags.backlog){
  if(flags.run) throw Error("--backlog derives work; it cannot be combined with --run");
  return flags;
 }
 if(!flags.config || !flags.model) throw Error("Require --config <file> and --model <model>");
 if(flags.run && !flags.memoryUrl && !process.env.SVELKA_MNEMONICS_URL) {
  throw Error("Require a verified Mnemonics endpoint (--memory-url or SVELKA_MNEMONICS_URL)");
 }
 if(flags.deadlineMinutes!==undefined && (!Number.isInteger(flags.deadlineMinutes) || flags.deadlineMinutes<1 || flags.deadlineMinutes>30)) throw Error("--deadline-minutes must be an integer between 1 and 30");
 if(flags.rounds!==undefined && (!Number.isInteger(flags.rounds) || flags.rounds<1 || flags.rounds>2)) throw Error("--rounds must be 1 or 2 (SELF_IMPROVING.md maxRounds)");
 return flags;
}

export function readRsiCycleTasks(path: string): RsiTask[] {
 const file=statSync(path);
 if(!file.isFile() || file.size > 16_384) throw Error("RSI config must be a regular JSON file <=16 KiB");
 const payload=JSON.parse(readFileSync(path,"utf8")) as {tasks?: RsiTask[]};
 if(!payload || !Array.isArray(payload.tasks)) throw Error("RSI config requires tasks array");
 validateRsiTasks(payload.tasks);
 return payload.tasks;
}

if(import.meta.main){
 try{
  const flags=parseRsiCycleFlags(process.argv.slice(2));
  if(flags.backlog){
   // Derived, not authored: every task comes from a probe that fails right now.
   console.log(formatBacklogReport());
   console.log(JSON.stringify({status:"backlog",tasks:deriveRsiTasks({maxTasks:2})},null,2));
   // The backlog branch is the whole job here: falling through would validate a
   // proof command that a report-only run has no reason to carry.
   process.exit(0);
  } else {
  const tasks=readRsiCycleTasks(flags.config);
  if(!flags.run){
   console.log(JSON.stringify({
    status:"preview",cwd:flags.cwd,model:flags.model,tasks,
    maximumTasks:2,maximumDurationMinutes:flags.deadlineMinutes ?? 10,
    gates:["executed checks","independent peer review","static Red Team","verified Mnemonics ingest"],
    promotion:flags.campaign ? "verified patches committed to a NEW private worktree branch; no merge, push or deploy" : flags.apply ? "verified winning patch applied and committed to the main checkout; no push or deploy" : "isolated candidate only; never commit, merge, push or deploy",
   },null,2));
  } else {
   const memoryUrl=(flags.memoryUrl||process.env.SVELKA_MNEMONICS_URL||"").trim();
   const healthTarget=await preflightMnemonics(memoryUrl);
   console.error(`[RSI] Mnemonics preflight OK (${healthTarget}); tasks=${tasks.map(task=>task.id).join(",")}`);
   const result=await runRsiEvidenceCycle({
    cwd:flags.cwd,model:flags.model,tasks,
    memoryUrl,
    maxTasks:2,deadlineMs:(flags.deadlineMinutes ?? 10)*60_000,
    ...(flags.rounds!==undefined ? { developmentMaxRounds:flags.rounds } : {}),
    ...(flags.apply ? { developmentApply: true } : {}),
    promoteToCampaign:flags.campaign,
    harness2: flags.harness2 ? { enabled:true, proposalTokens:2048 } : undefined,
    onProgress: message=>console.error(`[RSI] ${message}`),
   });
   console.log(JSON.stringify(result,null,2));
   if(result.status!=="accepted")process.exitCode=1;
  }
  }
 }catch(error){
  console.error(`RSI cycle blocked: ${error instanceof Error?error.message:String(error)}`);
  process.exitCode=2;
 }
}
