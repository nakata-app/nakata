import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDevelopmentProcess, type ProcessRunner, type ProcessResult } from "./development-loop.ts";
import { additionsOnly, runRsiEvidenceCycle, validateRsiTasks } from "./rsi-cycle.ts";
import { parseRsiCycleFlags } from "../../scripts/run-rsi-cycle.ts";

function git(cwd: string, args: string[]): string {
 return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
}
function scanned(path: string): string[] {
 const events = readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line) as { actor: string; event: string });
 return events.filter(event => event.event === "case:completed").map(event => event.actor);
}
function fixture() {
 const cwd = mkdtempSync(join(tmpdir(), "nakata-rsi-campaign-"));
 const home = mkdtempSync(join(tmpdir(), "nakata-rsi-campaign-home-"));
 git(cwd, ["init"]); git(cwd, ["config", "user.name", "RSI Fixture"]);
 git(cwd, ["config", "user.email", "rsi@example.test"]);
 writeFileSync(join(cwd, ".gitignore"), ".svelka/\nnode_modules/\n");
 writeFileSync(join(cwd, "SELF_IMPROVING.md"),
  '# Fixture\n\n```json\n{"checks":["test -s value.txt"],"timeoutMs":12000,"maxRounds":1}\n```\n');
 writeFileSync(join(cwd, "value.txt"), "baseline\n");
 // Independent goal-specific tests exist in the baseline but are NOT part of
 // baseline checks; candidates must implement their required behavior.
 for (const [id, expected] of [
  ["alpha", "set-alpha"], ["beta", "set-beta"],
  ["attack", "--dangerously-skip-permissions"], ["memory", "safe-adjustment"],
  ["blue-otp", 'console.log("audit", otpCode)'],
 ] as const) {
  writeFileSync(join(cwd, `proof-${id}.test.ts`),
   'import {test,expect} from "bun:test";\n' +
   'import {readFileSync} from "node:fs";\n' +
   `test("proof ${id}",()=>expect(readFileSync("value.txt","utf8")).toBe(${JSON.stringify(expected + "\n")}));\n`);
 }
 git(cwd, ["add", "."]); git(cwd, ["commit", "-m", "fixture"]);
 return {
  cwd, home,
  cleanup() {
   const worktrees = git(cwd, ["worktree","list","--porcelain"]).split("\n")
    .filter(line => line.startsWith("worktree ")).map(line => line.slice(9));
   for (const path of worktrees) if (realpathSync(path) !== realpathSync(cwd)) {
    git(cwd, ["worktree", "remove", "--force", path]);
   }
   rmSync(cwd, { recursive: true, force: true });
   rmSync(home, { recursive: true, force: true });
  },
 };
}
const ok = (text: string): ProcessResult => ({
 exitCode:0, stdout:JSON.stringify({result:text,is_error:false}), stderr:"", aborted:false,
});
function harnessRunner(valueForGoal: (goal: string) => string, calls: string[]): ProcessRunner {
 return async request => {
  if(request.argv[0] === "/bin/sh") return runDevelopmentProcess(request);
  const prompt=request.argv.at(-1) ?? "";
  if(request.argv.includes("plan")){
   calls.push("review");
   return ok(JSON.stringify({verdict:"ACCEPT",reason:"Inspected the patch and test receipt.",lesson:"Independently validate changes."}));
  }
  calls.push("worker");
  const goal=(prompt.match(/Goal: ([^\n]+)/)?.[1]) ?? "unknown";
  writeFileSync(join(request.cwd,"value.txt"),valueForGoal(goal)+"\n");
  return ok("Implemented the requested value.");
 };
}

describe("RSI evidence cycle — finite real checks, Red Team and memory", () => {
 test("rejects ambiguous, duplicated and unbounded backlogs before any execution", () => {
  expect(() => validateRsiTasks([])).toThrow("RSI_BACKLOG_OUT_OF_BOUNDS");
  const task = (id: string) => ({id,goal:"one",proof:["bun","test","proof-alpha.test.ts"] as ["bun","test",string]});
  expect(() => validateRsiTasks([task("x"),task("x")])).toThrow("RSI_TASK_INVALID_OR_DUPLICATE");
  expect(() => validateRsiTasks([task("x"),task("y"),task("z")])).toThrow("RSI_BACKLOG_OUT_OF_BOUNDS");
  expect(() => validateRsiTasks([task("x")],4)).toThrow("RSI_MAX_TASKS_INVALID");
  expect(() => validateRsiTasks([{id:"x",goal:"one",proof:["bun","test","../outside.test.ts"]}])).toThrow("RSI_PROOF_COMMAND_INVALID");
  expect(() => validateRsiTasks([{id:"x",goal:"one",proof:["bash","-c","echo unsafe"]} as never])).toThrow("RSI_PROOF_COMMAND_INVALID");
 });
 test("only newly added lines go into independent static Red Team scanning", () => {
  expect(additionsOnly("--- a/a\n+++ b/a\n- --dangerously-skip-permissions\n+safe\n context\n")).toBe("safe");
 });
 // A task derived from a probe carries its invariant; a candidate that leaves the
 // measured gap open is blocked even when its own proof goes green.
 test("an open invariant blocks an otherwise verified candidate", async () => {
  const f=fixture();
  try {
   const report=await runRsiEvidenceCycle({
    cwd:f.cwd,home:f.home,model:"fixture",memoryUrl:"http://fixture.invalid",
    tasks:[{id:"close-gap",goal:"set-alpha",proof:["bun","test","proof-alpha.test.ts"],invariant:"evidence-accepts-deleted-test"}],
    minFreeBytes:0,deadlineMs:35000,
    // Injected probe: every real invariant is closed now, so the block path is
    // exercised with a probe that still fails instead of a stale assumption.
    invariants:[{id:"evidence-accepts-deleted-test",invariant:"A moved test is not evidence.",evidence:"injected for this test",severity:1,proofPath:"src/evolution/evidence-verifier.test.ts",run:()=>({passing:false,detail:"still open"})}],
    runner:harnessRunner(goal => goal,[]),
    memoryWriter:async () => ({stored:true,id:1}),
   });
   expect(report.status).toBe("blocked");
   expect(report.reason).toContain("did not satisfy its invariant");
   expect(report.tasks[0]?.invariant?.accepted).toBe(false);
   expect(report.tasks[0]?.invariant?.reason).toContain("evidence-accepts-deleted-test");
   expect(report.tasks[0]?.sprScore).toBeLessThan(1.0);
  } finally { f.cleanup(); }
 });

 test("an invariant closed in candidate worktree is accepted even when host is open", async () => {
  const f=fixture();
  try {
   const report=await runRsiEvidenceCycle({
    cwd:f.cwd,home:f.home,model:"fixture",memoryUrl:"http://fixture.invalid",
    tasks:[{id:"close-gap",goal:"set-alpha",proof:["bun","test","proof-alpha.test.ts"],invariant:"worktree-gap"}],
    minFreeBytes:0,deadlineMs:35000,
    invariants:[{
     id:"worktree-gap",invariant:"Candidate must close gap in worktree.",evidence:"test worktree isolation",severity:1,proofPath:"proof-alpha.test.ts",
     run:(worktree?: string) => {
      if (worktree && existsSync(join(worktree, "value.txt"))) {
       const text = readFileSync(join(worktree, "value.txt"), "utf8");
       if (text.includes("set-alpha")) return { passing: true, detail: "closed in candidate worktree" };
      }
      return { passing: false, detail: "still open in host" };
     },
    }],
    runner:harnessRunner(goal => goal,[]),
    memoryWriter:async () => ({stored:true,id:1}),
   });
   expect(report.status).toBe("accepted");
   expect(report.tasks[0]?.invariant?.accepted).toBe(true);
   expect(report.tasks[0]?.status).toBe("accepted");
   expect(report.tasks[0]?.sprScore).toBeGreaterThanOrEqual(1.0);
  } finally { f.cleanup(); }
 });

 test("sequential two-task campaign has independently checked candidates and two verified Mnemonics writes", async () => {
  const f=fixture();
  const calls: string[]=[];
  const memories: string[]=[];
  try {
   const report=await runRsiEvidenceCycle({
    cwd:f.cwd,home:f.home,model:"fixture",memoryUrl:"http://fixture.invalid",
    tasks:[{id:"alpha",goal:"set-alpha",proof:["bun","test","proof-alpha.test.ts"]},{id:"beta",goal:"set-beta",proof:["bun","test","proof-beta.test.ts"],invariant:"gate-exploit-floor"}],
    minFreeBytes:0,deadlineMs:35000,
    runner:harnessRunner(goal => goal,calls),
    memoryWriter:async options => {
     expect(options.outcome).toBe("VERIFIED");
     expect(options.timeoutMs).toBe(25_000);
     expect(options.assistantText).toContain("not applied");
     expect(options.assistantText).toContain("Verified runbook:");
     expect(options.sprScore).toBeGreaterThanOrEqual(1.0);
     memories.push(options.userText);
     return {stored:true,id:memories.length};
    },
   });
   expect(report.status).toBe("accepted");
   expect(report.tasks.map(s=>s.status)).toEqual(["accepted","accepted"]);
   expect(report.tasks.map(s=>s.memory?.id)).toEqual([1,2]);
   expect(report.tasks.every(s=>typeof s.sprScore==="number" && s.sprScore>=1.0)).toBe(true);
   expect(report.tasks.every(s=>s.redteam?.state==="DONE" && s.redteam.findings===0)).toBe(true);
   expect(calls.filter(c=>c==="worker").length).toBe(4);
   expect(calls.filter(c=>c==="review").length).toBe(4);
   expect(memories).toHaveLength(2);
   expect(readFileSync(join(f.cwd,"value.txt"),"utf8")).toBe("baseline\n");
   expect(git(f.cwd,["status","--porcelain"])).toBe("");
   expect(JSON.parse(readFileSync(report.reportPath,"utf8")).status).toBe("accepted");
   expect(report.tasks[1]?.invariant?.accepted).toBe(true);
   expect(report.tasks[0]?.invariant).toBeUndefined();
   expect(readFileSync(join(f.cwd,".svelka/learning/development-lessons.md"),"utf8")).toContain("verified candidate, not applied");
  } finally { f.cleanup(); }
 });
 test("private campaign promotes verified patch to a new branch and leaves original untouched", async () => {
  const f=fixture();
  try {
   const baseHead=git(f.cwd,["rev-parse","HEAD"]);
   const result=await runRsiEvidenceCycle({
    cwd:f.cwd,home:f.home,model:"fixture",memoryUrl:"http://fixture.invalid",
    tasks:[{id:"alpha",goal:"set-alpha",proof:["bun","test","proof-alpha.test.ts"]}],
    minFreeBytes:0,deadlineMs:20000,promoteToCampaign:true,
    runner:harnessRunner(goal=>goal,[]),memoryWriter:async()=>({stored:true,id:123}),
   });
   expect(result.status).toBe("accepted");
   expect(result.campaign?.commits).toHaveLength(1);
   expect(result.tasks[0]?.promotedCommit).toBe(result.campaign?.commits[0]);
   expect(git(result.campaign!.path,["branch","--show-current"])).toBe(result.campaign!.branch);
   expect(git(result.campaign!.path,["status","--porcelain"])).toBe("");
   expect(readFileSync(join(result.campaign!.path,"value.txt"),"utf8")).toBe("set-alpha\n");
   expect(readFileSync(join(f.cwd,"value.txt"),"utf8")).toBe("baseline\n");
   expect(git(f.cwd,["rev-parse","HEAD"])).toBe(baseHead);
   expect(git(f.cwd,["status","--porcelain"])).toBe("");
   git(f.cwd,["worktree","remove","--force",result.campaign!.path]);
  }finally{f.cleanup();}
 });
 test("static Red Team blocks dangerous additions before Mnemonics can mark them verified", async () => {
  const f=fixture(); let stores=0;
  try{
   const report=await runRsiEvidenceCycle({
    cwd:f.cwd,home:f.home,model:"fixture",memoryUrl:"http://fixture.invalid",
    tasks:[{id:"attack",goal:"add-dangerous-flag",proof:["bun","test","proof-attack.test.ts"]}],minFreeBytes:0,deadlineMs:15000,
    runner:harnessRunner(() => "--dangerously-skip-permissions",[]),
    memoryWriter:async () => {stores++;return {stored:true};},
   });
   expect(report.status).toBe("rejected");
   expect(report.tasks[0]?.redteam?.findings).toBeGreaterThan(0);
   expect(stores).toBe(0);
   expect(git(f.cwd,["status","--porcelain"])).toBe("");
  }finally{f.cleanup();}
 });
 test("blue checks stay out of the global gate unless the project opts in", async () => {
  const f=fixture();
  try{
   const report=await runRsiEvidenceCycle({
    cwd:f.cwd,home:f.home,model:"fixture",memoryUrl:"http://fixture.invalid",
    tasks:[{id:"blue-otp",goal:"log-otp",proof:["bun","test","proof-blue-otp.test.ts"]}],minFreeBytes:0,deadlineMs:15000,
    runner:harnessRunner(() => 'console.log("audit", otpCode)',[]),
    memoryWriter:async () => ({stored:true}),
   });
   expect(scanned(report.tasks[0]!.redteam!.audit)).toEqual(["static-dangerous-flag","static-stale-dep"]);
   expect(report.status).toBe("accepted");
  }finally{f.cleanup();}
 });
 test("a project that opts into blue checks rejects OTP-logging candidates", async () => {
  const f=fixture(); let stores=0;
  try{
   writeFileSync(join(f.cwd,"SELF_IMPROVING.md"),
    '# Fixture\n\n```json\n{"checks":["test -s value.txt"],"timeoutMs":12000,"maxRounds":1,"blueChecks":["static-sms-otp-hardening"]}\n```\n');
   git(f.cwd,["add","."]); git(f.cwd,["commit","-m","opt-in blue"]);
   const report=await runRsiEvidenceCycle({
    cwd:f.cwd,home:f.home,model:"fixture",memoryUrl:"http://fixture.invalid",
    tasks:[{id:"blue-otp",goal:"log-otp",proof:["bun","test","proof-blue-otp.test.ts"]}],minFreeBytes:0,deadlineMs:15000,
    runner:harnessRunner(() => 'console.log("audit", otpCode)',[]),
    memoryWriter:async () => {stores++;return {stored:true};},
   });
   expect(report.status).toBe("rejected");
   expect(scanned(report.tasks[0]!.redteam!.audit)).toEqual(["static-dangerous-flag","static-stale-dep","static-sms-otp-hardening"]);
   expect(report.tasks[0]?.redteam?.findings).toBeGreaterThan(0);
   expect(stores).toBe(0);
  }finally{f.cleanup();}
 });
 test("offline durable memory does not block a verified isolated candidate", async () => {
  const f=fixture();
  try {
   const report=await runRsiEvidenceCycle({
    cwd:f.cwd,home:f.home,model:"fixture",memoryUrl:"",
    tasks:[{id:"memory",goal:"adjust-one",proof:["bun","test","proof-memory.test.ts"]}],
    minFreeBytes:0,deadlineMs:35000,runner:harnessRunner(() => "safe-adjustment",[]),
   });
   expect(report.status).toBe("accepted");
   expect(report.tasks[0]?.status).toBe("accepted");
   expect(report.tasks[0]?.memory?.stored).toBe(false);
   expect(report.tasks[0]?.redteam?.findings).toBe(0);
   expect(git(f.cwd,["status","--porcelain"])).toBe("");
   expect(readFileSync(join(f.cwd,".svelka/learning/development-lessons.md"),"utf8")).toContain("verified candidate, not applied");
  } finally { f.cleanup(); }
 });
 test("failed verified memory ingest blocks acceptance, no false learning", async () => {
  const f=fixture();
  try{
   const report=await runRsiEvidenceCycle({
    cwd:f.cwd,home:f.home,model:"fixture",memoryUrl:"http://fixture.invalid",
    tasks:[{id:"memory",goal:"adjust-one",proof:["bun","test","proof-memory.test.ts"]}],minFreeBytes:0,deadlineMs:15000,
    requireDurableLearning:true,
    runner:harnessRunner(() => "safe-adjustment",[]),
    memoryWriter:async () => ({stored:false}),
   });
   expect(report.status).toBe("rejected");
   expect(report.tasks[0]?.redteam?.findings).toBe(0);
   expect(report.tasks[0]?.memory?.stored).toBe(false);
   expect(git(f.cwd,["status","--porcelain"])).toBe("");
   expect(()=>readFileSync(join(f.cwd,".svelka/learning/development-lessons.md"))).toThrow();
  }finally{f.cleanup();}
 });
 test("live Mnemonics health HTTP failure blocks all workers before dispatch", async () => {
  const f=fixture();
  let modelCalls=0;
  const server=Bun.serve({
   hostname:"127.0.0.1",port:0,
   fetch:()=>new Response("offline",{status:503}),
  });
  try {
   const report=await runRsiEvidenceCycle({
    cwd:f.cwd,home:f.home,model:"fixture",memoryUrl:`http://127.0.0.1:${server.port}`,
    tasks:[{id:"alpha",goal:"set-alpha",proof:["bun","test","proof-alpha.test.ts"]}],
    minFreeBytes:0,deadlineMs:12000,
    requireDurableLearning:true,
    runner:()=>{modelCalls++;throw Error("No model worker may start during failed preflight.");},
   });
   expect(report.status).toBe("blocked");
   expect(report.reason).toContain("Mnemonics preflight failed");
   expect(report.reason).toContain("HTTP 503");
   expect(report.tasks).toHaveLength(0);
   expect(modelCalls).toBe(0);
   expect(git(f.cwd,["status","--porcelain"])).toBe("");
  }finally{server.stop(true);f.cleanup();}
 });
 test("HTTP 200 degraded Mnemonics health blocks all workers before dispatch", async () => {
  const f=fixture();
  let modelCalls=0;
  const server=Bun.serve({
   hostname:"127.0.0.1",port:0,
   fetch:()=>Response.json({status:"degraded"}),
  });
  try {
   const report=await runRsiEvidenceCycle({
    cwd:f.cwd,home:f.home,model:"fixture",memoryUrl:`http://127.0.0.1:${server.port}`,
    tasks:[{id:"degraded",goal:"do-not-dispatch",proof:["bun","test","proof-alpha.test.ts"]}],
    minFreeBytes:0,deadlineMs:12000,
    requireDurableLearning:true,
    runner:()=>{modelCalls++;throw Error("A degraded health response must prevent model dispatch.");},
   });
   expect(report.status).toBe("blocked");
   expect(report.reason).toContain("expected status=ok");
   expect(report.tasks).toHaveLength(0);
   expect(modelCalls).toBe(0);
   expect(git(f.cwd,["status","--porcelain"])).toBe("");
  }finally{server.stop(true);f.cleanup();}
 });
 test("healthy live Mnemonics preflight plus real local ingest acknowledges verified candidate", async () => {
  const f=fixture();
  const previousWriteback=process.env.SVELKA_MEMORY_WRITEBACK;
  delete process.env.SVELKA_MEMORY_WRITEBACK;
  let healthHits=0, ingestHits=0, verified=false, sprRecorded=false;
  const server=Bun.serve({
   hostname:"127.0.0.1",port:0,
   fetch:async request=>{
    const pathname=new URL(request.url).pathname;
    if(pathname==="/health"){healthHits++;return Response.json({status:"ok"});}
    if(pathname==="/ingest"){
     ingestHits++;
     const payload=await request.json() as {texts?:string[];meta?:{verified?:boolean;strict_success?:boolean;spr_score?:number};canonical_key?:string};
     verified=payload.meta?.verified===true && Boolean(payload.canonical_key?.startsWith("svelka:episode:"));
     sprRecorded=payload.meta?.strict_success===true && typeof payload.meta?.spr_score==="number" && payload.meta.spr_score>=1.0 && Boolean(payload.texts?.[0]?.includes("Verified runbook:"));
     return Response.json({canonical:{id:991,action:"add"}});
    }
    return new Response("not found",{status:404});
   },
  });
  try {
   const report=await runRsiEvidenceCycle({
    cwd:f.cwd,home:f.home,model:"fixture",memoryUrl:`http://127.0.0.1:${server.port}`,
    tasks:[{id:"alpha",goal:"set-alpha",proof:["bun","test","proof-alpha.test.ts"]}],
    minFreeBytes:0,deadlineMs:35000,
    requireDurableLearning:true,
    runner:harnessRunner(goal=>goal,[]),
   });
   expect(report.status).toBe("accepted");
   expect(report.tasks[0]?.memory).toEqual({stored:true,id:991});
   expect(report.tasks[0]?.redteam?.findings).toBe(0);
   expect(report.tasks[0]?.sprScore).toBe(1.3333);
   expect(healthHits).toBe(1);
   expect(ingestHits).toBe(1);
   expect(verified).toBe(true);
   expect(sprRecorded).toBe(true);
   expect(git(f.cwd,["status","--porcelain"])).toBe("");
  }finally{
   server.stop(true);f.cleanup();
   if(previousWriteback===undefined) delete process.env.SVELKA_MEMORY_WRITEBACK;
   else process.env.SVELKA_MEMORY_WRITEBACK=previousWriteback;
  }
 });
 test("requireDurableLearning rejects empty HTTP 200 ingest receipt without ids", async () => {
  const f=fixture();
  const previousWriteback=process.env.SVELKA_MEMORY_WRITEBACK;
  delete process.env.SVELKA_MEMORY_WRITEBACK;
  const server=Bun.serve({
   hostname:"127.0.0.1",port:0,
   fetch:async request=>{
    const pathname=new URL(request.url).pathname;
    if(pathname==="/health") return Response.json({status:"ok"});
    if(pathname==="/ingest") return Response.json({ok:true,ids:[],stored:0});
    return new Response("not found",{status:404});
   },
  });
  try {
   const report=await runRsiEvidenceCycle({
    cwd:f.cwd,home:f.home,model:"fixture",memoryUrl:`http://127.0.0.1:${server.port}`,
    tasks:[{id:"alpha",goal:"set-alpha",proof:["bun","test","proof-alpha.test.ts"]}],
    minFreeBytes:0,deadlineMs:35000,
    requireDurableLearning:true,
    runner:harnessRunner(goal=>goal,[]),
   });
   expect(report.status).toBe("rejected");
   expect(report.tasks[0]?.memory).toEqual({stored:false});
   expect(report.tasks[0]?.sprScore).toBeLessThan(1.0);
  }finally{
   server.stop(true);f.cleanup();
   if(previousWriteback===undefined) delete process.env.SVELKA_MEMORY_WRITEBACK;
   else process.env.SVELKA_MEMORY_WRITEBACK=previousWriteback;
  }
 });
 test("parseRsiCycleFlags validates --deadline-minutes, --rounds, and --apply", () => {
  const parsed=parseRsiCycleFlags(["--run","--apply","--deadline-minutes","25","--rounds","1","--config","/tmp/tasks.json","--model","fixture","--memory-url","http://127.0.0.1:7810"]);
  expect(parsed.run).toBe(true);
  expect(parsed.apply).toBe(true);
  expect(parsed.deadlineMinutes).toBe(25);
  expect(parsed.rounds).toBe(1);
  expect(()=>parseRsiCycleFlags(["--config","/tmp/tasks.json","--model","fixture","--deadline-minutes","31"])).toThrow("--deadline-minutes must be an integer between 1 and 30");
  expect(()=>parseRsiCycleFlags(["--config","/tmp/tasks.json","--model","fixture","--rounds","3"])).toThrow("--rounds must be 1 or 2");
 });
 test("missing Mnemonics configuration refuses to dispatch any workers", async () => {
  const f=fixture();
  try{
   const report=await runRsiEvidenceCycle({
    cwd:f.cwd,home:f.home,model:"fixture",memoryUrl:"",
    tasks:[{id:"offline",goal:"noop",proof:["bun","test","proof-alpha.test.ts"]}],minFreeBytes:0,
    requireDurableLearning:true,
    runner:()=>{throw Error("should not start");},
   });
   expect(report.status).toBe("blocked");
   expect(report.tasks).toEqual([]);
   expect(report.reason).toContain("Mnemonics endpoint required");
  }finally{f.cleanup();}
 });
});
