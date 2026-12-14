import { execFileSync } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statfsSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { runtimeHome } from "../profile/runtime.ts";
import { computeSprScore } from "../evolution/evidence-verifier.ts";
import { AuditTrail, DangerousFlagCheck, PhishingPretextCheck, PluginRegistry, SmsOtpHardeningCheck, StaleDependencyCheck, TestEngine } from "../redteam/index.ts";
import { writeTurnMemory, type WriteTurnMemoryOptions, type WriteTurnMemoryResult } from "../memory/mnemonics-writeback.ts";
import {
 parseDevelopmentConfig,
 runDevelopmentLoop,
 runDevelopmentProcess,
 type DevelopmentReport,
 type ProcessRunner,
 type BlueCheckId,
} from "./development-loop.ts";

/**
 * A finite evidence-first RSI experiment. Tasks are selected from an explicit
 * bounded backlog, not generated from untrusted peer output. An isolated patch
 * is reviewed, tested, red-teamed and durably memorized before acceptance.
 * No accepted patch is automatically applied, committed, pushed or deployed.
 */
import { snapshotInvariants, verifyInvariantGate, type HardeningProbe } from "./rsi-invariants.ts";

// Blue-team static checks hard-code one company's defensive policy (OTP
// handling, phishing-surface wording). They stay out of the global gate: a
// project opts in by listing them in SELF_IMPROVING.md's `blueChecks`.
const BLUE_CHECKS = new Map<BlueCheckId, Parameters<PluginRegistry["register"]>[0]>([
 ["static-sms-otp-hardening", SmsOtpHardeningCheck],
 ["static-phishing-pretext", PhishingPretextCheck],
]);

function projectBlueChecks(cwd: string): BlueCheckId[] {
 const path = join(cwd, "SELF_IMPROVING.md");
 if (!existsSync(path)) return [];
 try { return parseDevelopmentConfig(readFileSync(path, "utf8")).blueChecks; }
 catch (error) { throw new Error(`SELF_IMPROVING.md blueChecks rejected: ${(error as Error).message}`); }
}

export interface RsiTask {
 id: string;
 goal: string;
 /** Precommitted acceptance tests run ONLY on the candidate, after baseline checks. */
 proof: [ "bun", "test", ...string[] ];
 /** Optional invariant id from rsi-invariants; re-checked on the candidate before acceptance. */
 invariant?: string;
}
export interface RsiStepReceipt {
 task: RsiTask;
 status: DevelopmentReport["status"] | "blocked";
 reason: string;
 reportPath?: string;
 patchHash?: string;
 proof?: { exitCode: number | null; aborted: boolean; output: string };
 redteam?: { state: string; findings: number; errors: number; timeouts: number; audit: string };
 memory?: { stored: boolean; id?: number };
 /** Only set for tasks derived from an invariant probe. */
 invariant?: { accepted: boolean; reason: string };
 /** Terminal-RSI (arXiv:2610.22192 Eq. 7) Success-Prioritized Reward: >= 1.0 iff strict terminal gate passed. */
 sprScore?: number;
 promotedCommit?: string;
}
export interface RsiCycleReceipt {
 id: string;
 status: "accepted" | "blocked" | "rejected" | "cancelled";
 startedAt: string;
 endedAt: string;
 tasks: RsiStepReceipt[];
 reason: string;
 reportPath: string;
 /** Optional private campaign branch. Never the user's original branch. */
 campaign?: { branch: string; path: string; commits: string[] };
}
export interface RsiCycleOptions {
 cwd: string;
 model: string;
 tasks: RsiTask[];
 home?: string;
 memoryUrl?: string;
 maxTasks?: number;
 deadlineMs?: number;
 minFreeBytes?: number;
 /** Optional one-run corrective retry cap; never raises the project's frozen limit. */
 developmentMaxRounds?: number;
 /** Opt-in: apply the verified winning patch to the main checkout and commit it. */
 developmentApply?: boolean;
 /** Optional Harness²-style contrastive Propose–Probe–Compose layer. */
 harness2?: { enabled?: boolean; proposalTokens?: number };
 /** Explicit opt-in: apply only VERIFIED patches to a private Git campaign branch. */
 promoteToCampaign?: boolean;
 /** Durable memory is optional evidence enrichment; when true it becomes a hard gate. */
 requireDurableLearning?: boolean;
 /** Probe catalogue the invariant gate judges candidates with; defaults to the real
  *  harness probes. Injectable so the block path stays testable after every real
  *  invariant has been closed. */
 invariants?: readonly HardeningProbe[];
 signal?: AbortSignal;
 onProgress?: (event: string) => void;
 runner?: ProcessRunner;
 memoryWriter?: (options: WriteTurnMemoryOptions) => Promise<WriteTurnMemoryResult | null>;
}

export function validateRsiTasks(tasks: readonly RsiTask[], maxTasks = 2): void {
 if (!Number.isInteger(maxTasks) || maxTasks < 1 || maxTasks > 3) throw Error("RSI_MAX_TASKS_INVALID");
 if (!Array.isArray(tasks) || tasks.length === 0 || tasks.length > maxTasks) throw Error("RSI_BACKLOG_OUT_OF_BOUNDS");
 const ids = new Set<string>();
 for (const task of tasks) {
  if (!task || typeof task.id !== "string" || !/^[A-Za-z0-9_.-]{1,64}$/.test(task.id) ||
      typeof task.goal !== "string" || !task.goal.trim() || task.goal.length > 4000 ||
      ids.has(task.id)) throw Error("RSI_TASK_INVALID_OR_DUPLICATE");
  if (task.invariant !== undefined &&
      (typeof task.invariant !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(task.invariant))) {
   throw Error("RSI_TASK_INVARIANT_INVALID");
  }
  // Only fixed, explicit Bun test files. No shell, flags, traversals or model-chosen commands.
  if (!Array.isArray(task.proof) || task.proof.length < 3 || task.proof.length > 5 ||
      task.proof[0] !== "bun" || task.proof[1] !== "test" ||
      !task.proof.slice(2).every((path: string) => typeof path === "string" &&
       /^[A-Za-z0-9_./-]+\.test\.tsx?$/.test(path) &&
       !path.startsWith("/") && !path.split("/").includes(".."))) {
   throw Error("RSI_PROOF_COMMAND_INVALID");
  }
  ids.add(task.id);
 }
}

/** Test only new added lines, not removed hazardous code or unchanged context. */
export function additionsOnly(patch: string): string {
 return patch.split(/\r?\n/).filter(line => line.startsWith("+") && !line.startsWith("+++")).map(line => line.slice(1)).join("\n");
}

function git(cwd: string, args: string[], input?: string): string {
 return execFileSync("git", ["-C", cwd, ...args], {
  encoding: "utf8", timeout: 60_000, maxBuffer: 1_000_000,
  input, stdio: ["pipe", "pipe", "pipe"],
 }).trim();
}
function patchSafeForPromotion(patch: string): boolean {
 if (patch.includes("deleted file mode")) return false;
 const paths=[...patch.matchAll(/^diff --git a\/([^\n]+) b\/([^\n]+)$/gm)].map(m=>m[2]!);
 if(paths.length===0 || paths.length>16) return false;
 return paths.every(path =>
  path.length<=250 && !path.startsWith("/") && !path.split("/").includes("..") &&
  !/(?:^|\/)(?:AGENTS|CLAUDE|SELF_IMPROVING)\.md$/.test(path) &&
  !/(?:\.test\.[jt]sx?|\.spec\.[jt]sx?|bun\.lock|package\.json)$/.test(path));
}
async function promoteVerifiedCandidate(args: {
 campaignPath: string; development: DevelopmentReport; task: RsiTask; signal: AbortSignal;
}): Promise<string> {
 if(args.signal.aborted) throw Error("RSI_PROMOTION_CANCELLED");
 const winner=args.development.candidates.find(c=>c.index===args.development.winner);
 if(!winner?.patchHash || winner.status!=="accepted") throw Error("RSI_PROMOTION_NO_ACCEPTED_CANDIDATE");
 const patch=readFileSync(join(dirname(args.development.reportPath), `candidate-${winner.index}.patch`),"utf8");
 if (createHash("sha256").update(patch).digest("hex")!==winner.patchHash)
  throw Error("RSI_PROMOTION_PATCH_HASH_MISMATCH");
 if(!patchSafeForPromotion(patch)) throw Error("RSI_PROMOTION_UNSAFE_PATCH_PATH");
 if(git(args.campaignPath,["status","--porcelain"])) throw Error("RSI_PROMOTION_DIRTY_CAMPAIGN");
 if(git(args.campaignPath,["rev-parse","HEAD"])!==args.development.baseHead)
  throw Error("RSI_PROMOTION_STALE_BASE");
 git(args.campaignPath,["apply","--index","--check"],patch);
 git(args.campaignPath,["apply","--index"],patch);
 const checks=parseDevelopmentConfig(readFileSync(join(args.campaignPath,"SELF_IMPROVING.md"),"utf8")).checks;
 for(const command of checks){
  const result=await runDevelopmentProcess({
   argv:["/bin/sh","-c",command],cwd:args.campaignPath,signal:args.signal,env:{...process.env},
  });
  if(result.aborted || result.exitCode!==0)
   throw Error(`RSI_PROMOTION_REGRESSION_FAILED:${command}:${result.exitCode}`);
 }
 const proof=await runDevelopmentProcess({argv:args.task.proof,cwd:args.campaignPath,
  signal:args.signal,env:{...process.env,SVELKA_RSI_PROOF:"1"}});
 if(proof.aborted || proof.exitCode!==0)
  throw Error(`RSI_PROMOTION_PROOF_FAILED:${proof.exitCode}`);
 if(args.signal.aborted) throw Error("RSI_PROMOTION_CANCELLED");
 git(args.campaignPath,["diff","--cached","--check"]);
 git(args.campaignPath,["commit","-m",`rsi(${args.task.id}): verified isolated improvement`]);
 if(git(args.campaignPath,["status","--porcelain"]))
  throw Error("RSI_PROMOTION_WORKTREE_NOT_CLEAN");
 return git(args.campaignPath,["rev-parse","HEAD"]);
}

export async function runRsiEvidenceCycle(options: RsiCycleOptions): Promise<RsiCycleReceipt> {
 validateRsiTasks(options.tasks, options.maxTasks ?? 2);
 const deadlineMs = options.deadlineMs ?? 10 * 60_000;
 if (!Number.isInteger(deadlineMs) || deadlineMs < 1000 || deadlineMs > 30 * 60_000) throw Error("RSI_DEADLINE_INVALID");
 const minFreeBytes = options.minFreeBytes ?? 1024 ** 3;
 if (!Number.isSafeInteger(minFreeBytes) || minFreeBytes < 0) throw Error("RSI_DISK_LIMIT_INVALID");
 const baseUrl = (options.memoryUrl ?? process.env.SVELKA_MNEMONICS_URL ?? "").trim();
 const requireDurableLearning = options.requireDurableLearning ?? false;
 const home = resolve(options.home ?? runtimeHome());
 const id = randomUUID();
 const directory = join(home, ".svelka", "rsi-evidence", id);
 mkdirSync(directory, { recursive: true, mode: 0o700 });
 const report: RsiCycleReceipt = {
  id, status: "blocked", startedAt: new Date().toISOString(), endedAt: "",
  tasks: [], reason: "No verified iterations.", reportPath: join(directory, "report.json"),
 };
 const controller = new AbortController();
 const clock = setTimeout(() => controller.abort(Error("RSI_DEADLINE_REACHED")), deadlineMs);
 const signal = AbortSignal.any([controller.signal, ...(options.signal ? [options.signal] : [])]);
 const progress = (event: string) => { try { options.onProgress?.(event); } catch { /* observational only */ } };
 const writer = options.memoryWriter ?? writeTurnMemory;
 try {
  // Candidate verification must remain useful when the optional learning service is offline.
  // Safety still comes from the isolated worktree, frozen checks, independent review and Red Team.
  if (requireDurableLearning && !baseUrl) {
   report.reason = "Mnemonics endpoint required for this run but not configured."; return report;
  }
  if (requireDurableLearning && !options.memoryWriter) {
   const healthUrl = `${baseUrl.replace(/\/+$/, "")}/health`;
   try {
    const response = await fetch(healthUrl, { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
    if (response.status !== 200) throw Error(`HTTP ${response.status}`);
    const health: unknown = await response.json();
    if (typeof health !== "object" || health === null || (health as { status?: unknown }).status !== "ok") throw Error("unhealthy response; expected status=ok");
   } catch (error) {
    report.reason = `Mnemonics preflight failed: GET ${healthUrl} unavailable: ${error instanceof Error ? error.message : String(error)}.`; return report;
   }
  }
  let taskCwd = options.cwd;
  if (options.promoteToCampaign) {
   if (git(options.cwd, ["status", "--porcelain"])) {
    report.reason = "Source worktree is dirty; private campaign creation refused.";
    return report;
   }
   const disk = statfsSync(options.cwd);
   if (disk.bavail * disk.bsize < minFreeBytes) {
    report.reason = "RSI disk safety limit reached before campaign creation.";
    return report;
   }
   const sourceRoot = git(options.cwd, ["rev-parse", "--show-toplevel"]);
   const branch = `rsi/verified-${id.slice(0, 12)}`;
   const path = join(dirname(sourceRoot), `${basename(sourceRoot)}-rsi-${id.slice(0, 12)}`);
   try {
    git(sourceRoot, ["worktree", "add", "-b", branch, path, "HEAD"]);
    const sourceModules = join(sourceRoot, "node_modules");
    const campaignModules = join(path, "node_modules");
    if (existsSync(sourceModules) && !existsSync(campaignModules))
     symlinkSync(sourceModules, campaignModules, "dir");
   } catch (error) {
    report.reason = `Private campaign creation failed: ${String(error)}`;
    return report;
   }
   report.campaign = { branch, path, commits: [] };
   taskCwd = path;
   progress(`campaign:created:${branch}`);
  }
  // Captured once, before any candidate exists: what held then must still hold.
  const invariantBaseline = options.tasks.some(task => task.invariant) ? snapshotInvariants(options.invariants) : null;
  for (const task of options.tasks) {
   if (signal.aborted) { report.status = "cancelled"; report.reason = "RSI cycle cancelled before task dispatch."; break; }
   const disk = statfsSync(options.cwd);
   if (disk.bavail * disk.bsize < minFreeBytes) {
    report.reason = "RSI disk safety limit reached before task dispatch.";
    break;
   }
   const step: RsiStepReceipt = { task, status: "blocked", reason: "No validated candidate." };
   report.tasks.push(step);
   progress(`task:${task.id}:start`);
   let development: DevelopmentReport;
   try {
    development = await runDevelopmentLoop({
     cwd: taskCwd, model: options.model, home, goal: task.goal, signal,
     ...(options.developmentMaxRounds !== undefined ? { maxRoundsOverride: options.developmentMaxRounds } : {}),
     ...(options.developmentApply ? { apply: true } : {}),
     ...(options.runner ? { runner: options.runner } : {}),
     ...(options.harness2 ? { harness2: options.harness2 } : {}),
     onProgress: message => progress(`task:${task.id}:${message}`),
     candidateGate: async gate => {
      const passedCheckCount = gate.candidate.checks.filter(c => c.exitCode === 0).length;
      if (signal.aborted) {
       step.sprScore = Number(computeSprScore(false, passedCheckCount).toFixed(4));
       return { accepted: false, reason: "RSI_DEADLINE_REACHED" };
      }
      const patchHash = createHash("sha256").update(gate.patch).digest("hex");
      if (!gate.patch.trim() || patchHash !== gate.candidate.patchHash ||
          gate.candidate.checks.length === 0 || gate.candidate.checks.some(c => c.exitCode !== 0)) {
       step.sprScore = Number(computeSprScore(false, passedCheckCount).toFixed(4));
       return { accepted: false, reason: "Unverified patch or missing executed checks." };
      }
      // Proof specifications are frozen in the parent backlog and their source
      // files must still match the committed baseline. Worker-edited tests
      // cannot silently turn an otherwise failing candidate green.
      for (const path of task.proof.slice(2)) {
       const baseline = execFileSync("git", ["-C", gate.candidate.worktree, "show", `${gate.baseHead}:${path}`], {
        encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"],
       });
       if (readFileSync(join(gate.candidate.worktree, path), "utf8") !== baseline) {
        step.sprScore = Number(computeSprScore(false, passedCheckCount).toFixed(4));
        return { accepted: false, reason: `Proof source changed from baseline: ${path}` };
       }
      }
      const proof = await runDevelopmentProcess({
       argv: task.proof, cwd: gate.candidate.worktree, signal,
       env: { ...process.env, SVELKA_RSI_PROOF: "1" },
      });
      step.proof = { exitCode: proof.exitCode, aborted: proof.aborted,
       output: (proof.stdout + proof.stderr).slice(-3000) };
      if (proof.aborted || proof.exitCode !== 0) {
       step.sprScore = Number(computeSprScore(false, passedCheckCount).toFixed(4));
       return { accepted: false, reason: `Goal-specific executable proof failed (exit=${proof.exitCode}).` };
      }
      if (task.invariant) {
       const invariantCheck = verifyInvariantGate(task.invariant, invariantBaseline ?? {}, options.invariants, gate.candidate.worktree);
       if (!invariantCheck.accepted) {
        step.sprScore = Number(computeSprScore(false, passedCheckCount + 1).toFixed(4));
        return { accepted: false, reason: `Candidate invariant gate failed: ${invariantCheck.reason}` };
       }
      }
      const registry = new PluginRegistry();
      registry.register(DangerousFlagCheck);
      registry.register(StaleDependencyCheck);
      const blueChecks = projectBlueChecks(options.cwd);
      for (const id of blueChecks) registry.register(BLUE_CHECKS.get(id)!);
      const audit = join(directory, `${task.id}-redteam.jsonl`);
      const engine = new TestEngine(registry, new AuditTrail(audit));
      const scan = await engine.run(`${id}:${task.id}`,
       { kind: "snippet", ref: `added-lines:${patchHash.slice(0,12)}`, content: additionsOnly(gate.patch) },
       ["static-dangerous-flag", "static-stale-dep", ...blueChecks]);
      step.redteam = { state: scan.state, findings: scan.findings.length, errors: scan.errors.length,
       timeouts: scan.timedOut.length, audit };
      writeFileSync(join(directory, `${task.id}-redteam.json`), JSON.stringify(scan, null, 2), { mode: 0o600 });
      if (scan.state !== "DONE" || scan.findings.length || scan.errors.length || scan.timedOut.length) {
       step.sprScore = Number(computeSprScore(false, passedCheckCount + 1).toFixed(4));
       return { accepted: false, reason: `Red Team flagged ${scan.findings.length} findings, ${scan.errors.length} errors and ${scan.timedOut.length} timeouts.` };
      }
      if (signal.aborted) {
       step.sprScore = Number(computeSprScore(false, passedCheckCount + 1).toFixed(4));
       return { accepted: false, reason: "RSI_DEADLINE_REACHED" };
      }
      const strictSprScore = Number(computeSprScore(true, passedCheckCount + 1).toFixed(4));
      const runbookChecks = [...gate.candidate.checks.map(c => c.command), task.proof.join(" ")].join(" -> ");
      const learned = baseUrl || options.memoryWriter ? await writer({
       userText: `RSI task ${task.id}: ${task.goal}`,
       assistantText: `Isolated verified candidate, not applied. Patch SHA-256 ${patchHash}. ` +
        `Verified runbook: ${runbookChecks}. ` +
        `Independent review ACCEPT; ${gate.candidate.checks.length} executed check(s) passed. ` +
        `Static Red Team: 2 scans, no findings. Evidence report: ${join(directory, task.id + "-redteam.json")}. ` +
        `Lesson: ${gate.candidate.lesson || "Preserve independent verification for this task."}`,
       cwd: gate.root, sessionId: gate.runId, outcome: "VERIFIED",
       sprScore: strictSprScore,
       // The Mnemonics server may finish embedding and commit after several seconds.
       // A 4s client abort can report stored:false even when the episode is
       // persisted later. Keep a bounded acknowledgement window, still governed
       // by the overall RSI cancellation signal.
       url: baseUrl, signal, timeoutMs: 25_000,
      }) : null;
      step.memory = learned ? { stored: learned.stored === true, ...(learned.id !== undefined ? { id: learned.id } : {}) } : { stored: false };
      if (requireDurableLearning && !learned?.stored) {
       step.sprScore = Number(computeSprScore(false, passedCheckCount + 1).toFixed(4));
       return { accepted: false, reason: "Mnemonics verified episode was not acknowledged; durable-learning mode requires a stored receipt." };
      }
      step.sprScore = strictSprScore;
      step.patchHash = patchHash;
      return { accepted: true, reason: learned?.stored ? "Peer review, executable checks, static Red Team and Mnemonics ingest succeeded." : "Peer review, executable checks and static Red Team succeeded; durable learning was unavailable and the candidate remains isolated." };
     },
    });
   } catch (error) {
    step.reason = error instanceof Error ? error.message : String(error);
    step.sprScore = step.sprScore ?? 0;
    report.reason = `Task ${task.id} blocked: ${step.reason}`;
    break;
   }
   step.status = development.status;
   step.reason = development.reason;
   step.reportPath = development.reportPath;
   if (step.sprScore === undefined) {
    const fallbackPassed = development.candidates.reduce((max, c) => Math.max(max, c.checks.filter(chk => chk.exitCode === 0).length), 0);
    step.sprScore = Number(computeSprScore(development.status === "accepted", fallbackPassed).toFixed(4));
   }
   if (task.invariant) {
    const winner = development.candidates.find(c => c.index === development.winner);
    const verdict = verifyInvariantGate(task.invariant, invariantBaseline ?? {}, options.invariants, winner?.worktree);
    step.invariant = verdict;
    if (!verdict.accepted) {
     step.status = "blocked";
     step.reason = verdict.reason;
     step.sprScore = Number(computeSprScore(false, (winner?.checks.filter(c => c.exitCode === 0).length ?? 0)).toFixed(4));
     report.status = "blocked";
     report.reason = `Task ${task.id} did not satisfy its invariant: ${verdict.reason}`;
     break;
    }
   }
   if (development.status !== "accepted" || step.redteam?.findings !== 0 || (requireDurableLearning && !step.memory?.stored)) {
    report.status = development.status === "cancelled" ? "cancelled" : development.status === "rejected" ? "rejected" : "blocked";
    report.reason = `Task ${task.id} did not satisfy all acceptance gates: ${development.reason}`;
    break;
   }
   if (report.campaign) {
    try {
     const commit = await promoteVerifiedCandidate({
      campaignPath: report.campaign.path, development, task, signal,
     });
     step.promotedCommit = commit;
     report.campaign.commits.push(commit);
     progress(`task:${task.id}:promoted:${commit.slice(0,12)}`);
    } catch (error) {
     step.status = "blocked";
     step.reason = error instanceof Error ? error.message : String(error);
     report.status = "blocked";
     report.reason = `Private campaign promotion stopped: ${step.reason}. No changes to the original checkout.`;
     break;
    }
   }
   progress(`task:${task.id}:verified`);
  }
  if (report.tasks.length === options.tasks.length && report.tasks.every(t =>
   t.status === "accepted" && (!requireDurableLearning || t.memory?.stored) && (!report.campaign || t.promotedCommit))) {
   report.status = "accepted";
   report.reason = report.campaign
    ? `${report.tasks.length} verified improvements committed sequentially to private campaign branch ${report.campaign.branch}; original checkout unchanged.`
    : `${report.tasks.length} bounded task(s) produced isolated verified candidates; no patches were applied.`;
  }
  return report;
 } finally {
  clearTimeout(clock);
  report.endedAt = new Date().toISOString();
  writeFileSync(report.reportPath, JSON.stringify(report, null, 2), { mode: 0o600 });
 }
}
