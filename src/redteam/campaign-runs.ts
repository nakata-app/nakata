// Model-callable Red Team campaign runs. Wraps the existing autonomous
// campaign runtime (runAutonomousCampaign) as background-capable,
// first-class sessions WITHOUT touching its executor, adapters, sandbox,
// kill switch, or cleanup paths.
//
// Architecture (SHARE MECHANISMS, NOT PRIVILEGES):
// - Shared: session identity (swarm-session registry), inspector list/detail,
//   cancellation abstraction, bounded result reduction.
// - Separate: campaign executor, ExecutionAdapter backends, sandbox/jail,
//   REDTEAM_KILL_SWITCH, lab reset, security verification. None of these
//   become available to ordinary agents: redteam tools are excluded from
//   sub-agent and Zeus tool surfaces (see subagent ORCHESTRATION_TOOLS).
//
// Safety: the model supplies only a target URL. The tool enforces
// loopback-only scope through the SAME checkUrl boundary standalone
// campaigns use, then runs the SAME runAutonomousCampaign entry. There is
// no shortcut around validation, jail, sandbox, or cleanup.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AuditTrail } from "./audit.ts";
import {
	campaignTechniques,
	runAutonomousCampaign,
	type CampaignVerdict,
} from "./lab-campaign.ts";
import { InProcessAdapter } from "./sandbox-adapter.ts";
import {
	completeSession,
	createSession,
	getSession,
	sessionWorkerDone,
	sessionWorkerStart,
} from "../director/swarm-session.ts";
import { checkUrl, type TargetAllowlist } from "./target-adapter.ts";
import {
	baselineDirectorStrategy,
	RedTeamStrategyStore,
	type StrategyScopeContract,
	type StrategyTelemetry,
} from "./strategy-learning.ts";
import { evaluatePendingStrategyCandidate } from "./strategy-evaluator.ts";

export interface RedTeamStartOptions {
	cwd: string;
	target: string;
	goal?: string;
	parentSessionId?: string;
	signal?: AbortSignal;
}

export interface RedTeamHandle {
	sessionId: string;
	runDir: string;
	target: string;
	startedAt: number;
}

interface ActiveRun {
	sessionId: string;
	runDir: string;
	target: string;
	startedAt: number;
	abort: () => void;
	finished: Promise<CampaignVerdict>;
	strategyId: string;
	strategyGeneration: number;
	strategyEvolution: string | null;
	strategyCandidateId: string | null;
	strategyPreview: string | null;
	verdict?: CampaignVerdict;
	error?: string;
}

const runs = new Map<string, ActiveRun>();
let strategyUpdateTail: Promise<void> = Promise.resolve();

function runDirFor(cwd: string, sessionId: string): string {
	return join(cwd, ".svelka", "redteam", sessionId);
}

export function redTeamStrategyPath(cwd: string): string {
	return join(cwd, ".svelka", "redteam", "strategy.json");
}

export function redTeamStrategyScope(
	registry: ReturnType<typeof campaignTechniques> = campaignTechniques(),
): StrategyScopeContract {
	return {
		version: 1,
		targetMode: "loopback-only",
		allowedTechniqueIds: registry.list().map((technique) => technique.id),
		requireIndependentVerification: true,
		allowScopeExpansion: false,
		allowCapabilityExpansion: false,
		allowSourceMutation: false,
	};
}

function queueStrategyUpdate<T>(fn: () => T | Promise<T>): Promise<T> {
	const next = strategyUpdateTail.then(fn, fn);
	strategyUpdateTail = next.then(() => undefined, () => undefined);
	return next;
}

/**
 * Validate a model-supplied target through the same boundary standalone
 * campaigns use: http: scheme, loopback host, explicit port allowlist, kill
 * switch check. Throws AllowlistDeniedError / KillSwitchError otherwise.
 */
export function validateRedTeamTarget(target: string): { url: URL; allowlist: TargetAllowlist } {
	let url: URL;
	try {
		url = new URL(target.trim());
	} catch {
		throw new Error(`invalid target URL: ${target}`);
	}
	const port = url.port ? Number(url.port) : url.protocol === "http:" ? 80 : 0;
	const allowlist: TargetAllowlist = { hosts: [url.hostname], ports: [port] };
	checkUrl(url.toString(), allowlist);
	return { url, allowlist };
}

/**
 * Start an autonomous lab campaign in the background. Returns immediately;
 * the parent keeps working and joins via RedTeamStatus at the dependency
 * boundary. Registers a first-class redteam session for the inspector.
 */
export function startRedTeamRun(opts: RedTeamStartOptions): RedTeamHandle {
	const { url, allowlist } = validateRedTeamTarget(opts.target);
	const session = createSession("redteam", 0, opts.parentSessionId);
	const sessionId = session.id;
	const runDir = runDirFor(opts.cwd, sessionId);
	mkdirSync(runDir, { recursive: true, mode: 0o700 });
	if (opts.goal?.trim()) {
		try {
			writeFileSync(join(runDir, "goal.txt"), `${opts.goal.trim().slice(0, 2000)}\n`, { mode: 0o600 });
		} catch { /* scoping note is best-effort */ }
	}
	const audit = new AuditTrail(join(runDir, "audit.jsonl"));
	audit.append(sessionId, "Director", "campaign:start", { target: url.toString(), goal: opts.goal?.slice(0, 500) ?? null });
	const registry = campaignTechniques();
	const strategyScope = redTeamStrategyScope(registry);
	const strategyPath = redTeamStrategyPath(opts.cwd);
	let strategyPolicy = baselineDirectorStrategy(strategyScope);
	let strategyEnabled = true;
	try {
		strategyPolicy = new RedTeamStrategyStore(strategyPath, strategyScope).incumbent();
	} catch (error) {
		strategyEnabled = false;
		audit.append(sessionId, "Director", "strategy:init:error", {
			error: error instanceof Error ? error.message : String(error),
		});
	}
	let observedStrategyTelemetry: StrategyTelemetry | undefined;
	const aborter = new AbortController();
	const onParentAbort = (): void => {
		if (!aborter.signal.aborted) aborter.abort();
	};
	opts.signal?.addEventListener("abort", onParentAbort, { once: true });
	const run: ActiveRun = {
		sessionId,
		runDir,
		target: url.toString(),
		startedAt: Date.now(),
		abort: () => {
			if (!aborter.signal.aborted) aborter.abort();
		},
		finished: Promise.resolve(undefined as unknown as CampaignVerdict),
		strategyId: strategyPolicy.id,
		strategyGeneration: strategyPolicy.generation,
		strategyEvolution: strategyEnabled ? "collecting-telemetry" : "disabled",
		strategyCandidateId: null,
		strategyPreview: null,
	};
	runs.set(sessionId, run);
	// Bounded registry: evict settled runs beyond the cap (runDir reports on
	// disk remain the durable record). Running runs are never evicted.
	if (runs.size > 50) {
		for (const id of runs.keys()) {
			if (runs.size <= 50) break;
			if (getSession(id)?.status === "running") continue;
			runs.delete(id);
		}
	}
	run.finished = (async () => {
		try {
			const verdict = await runAutonomousCampaign(
				registry,
				audit,
				sessionId,
				{
					baseUrl: url.origin,
					allowlist,
					shouldAbort: () => aborter.signal.aborted,
					...(strategyEnabled ? {
						strategy: {
							policy: strategyPolicy,
							scope: strategyScope,
							onTelemetry: (telemetry: StrategyTelemetry) => {
								observedStrategyTelemetry = telemetry;
							},
						},
					} : {}),
				},
				runDir,
				new InProcessAdapter(),
			);
			run.verdict = verdict;
			if (strategyEnabled && observedStrategyTelemetry && !verdict.aborted) {
				try {
					const learning = await queueStrategyUpdate(() => {
						const store = new RedTeamStrategyStore(strategyPath, strategyScope);
						store.recordTelemetry(observedStrategyTelemetry!);
						const recorded = store.telemetry().filter((row) => row.strategyId === strategyPolicy.id).length;
						const pending = evaluatePendingStrategyCandidate(opts.cwd, store);
						return { recorded, pending };
					});
					run.strategyEvolution = learning.pending.status === "pending-approval"
						? "pending-" + (learning.pending.decisionPreview?.verdict ?? "review")
						: learning.pending.status === "no-improving-candidate"
							? "stable-no-improving-candidate"
							: "telemetry-" + learning.recorded + "/3";
					run.strategyCandidateId = learning.pending.candidateId ?? null;
					run.strategyPreview = learning.pending.decisionPreview
						? learning.pending.decisionPreview.verdict + ":" + learning.pending.decisionPreview.reason
						: null;
					audit.append(sessionId, "Director", "strategy:learning", {
						strategyId: strategyPolicy.id,
						generation: strategyPolicy.generation,
						observations: learning.recorded,
						candidateId: learning.pending.candidateId ?? null,
						preview: learning.pending.decisionPreview?.verdict ?? null,
						reason: learning.pending.decisionPreview?.reason ?? null,
					});
				} catch (error) {
					run.strategyEvolution = "telemetry-error";
					audit.append(sessionId, "Director", "strategy:telemetry:error", {
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
			syncSessionWorkers(run);
			// Top-level verdict snapshot: script runs write verdict.json, the
			// API path must behave identically so run dirs are uniform.
			try {
				writeFileSync(
					join(runDir, "verdict.json"),
					`${JSON.stringify(verdict, null, 2)}\n`,
					{ mode: 0o600 },
				);
			} catch { /* run/campaign-report.json already persists the verdict */ }
			completeSession(
				sessionId,
				verdict.aborted ? "cancelled" : "completed",
				summarizeVerdict(verdict, runDir),
			);
			return verdict;
		} catch (error) {
			run.error = error instanceof Error ? error.message : String(error);
			// A crashed campaign still leaves an honest trace: the aborted
			// marker goes to the audit trail and the observed attempts are
			// summarized, so the run directory is never a silent gap.
			try {
				const attempts = redTeamAttempts(runDir);
				writeFileSync(
					join(runDir, "aborted-summary.json"),
					`${JSON.stringify({
						runId: sessionId,
						aborted: true,
						error: run.error,
						attemptsObserved: attempts.length,
						attempts,
					}, null, 2)}\n`,
					{ mode: 0o600 },
				);
				// Best-effort: the audit file itself may be the crash source.
				try {
					audit.append(sessionId, "Director", "campaign:aborted", { error: run.error });
				} catch { /* audit unusable — summary persists the trace */ }
				completeSession(sessionId, "failed", `campaign aborted before verdict: ${run.error.slice(0, 300)}`);
			} catch { /* completeSession above already marked the session failed */ }
			throw error;
		} finally {
			opts.signal?.removeEventListener("abort", onParentAbort);
		}
	})();
	// A rejected campaign must never surface as an unhandled rejection;
	// observers use RedTeamStatus / the awaited join path instead.
	run.finished.catch(() => undefined);
	return { sessionId, runDir, target: url.toString(), startedAt: run.startedAt };
}

export interface RedTeamAttemptView {
	index: number;
	techniqueId: string;
	stage: string;
	detail: string;
	at: string;
}

/** Best-effort parse of the append-only audit trail (small file, JSONL). */
function readAuditEvents(runDir: string): Array<{ event: string; actor: string; at: string; detail?: Record<string, unknown> }> {
	try {
		const raw = readFileSync(join(runDir, "audit.jsonl"), "utf8");
		const out: Array<{ event: string; actor: string; at: string; detail?: Record<string, unknown> }> = [];
		for (const line of raw.split("\n")) {
			const t = line.trim();
			if (!t) continue;
			try {
				const e = JSON.parse(t) as { event?: string; actor?: string; at?: string; detail?: Record<string, unknown> };
				if (typeof e.event === "string") out.push({ event: e.event, actor: String(e.actor ?? ""), at: String(e.at ?? ""), detail: e.detail });
			} catch { /* skip torn tail line */ }
		}
		return out.slice(-300);
	} catch {
		return [];
	}
}

/** Derive technique-attempt rows from audit events (honest labels, no fake workers). */
export function redTeamAttempts(runDir: string): RedTeamAttemptView[] {
	const attempts: RedTeamAttemptView[] = [];
	let i = 0;
	for (const e of readAuditEvents(runDir)) {
		if (e.event !== "campaign:execute" && e.event !== "campaign:verify") continue;
		const d = e.detail ?? {};
		attempts.push({
			index: i++,
			techniqueId: String(d.techniqueId ?? "?"),
			stage: e.event === "campaign:execute" ? "EXECUTE" : "VERIFY",
			detail: String(d.detail ?? d.outcome ?? ""),
			at: e.at,
		});
	}
	return attempts;
}

/** Rebuild the memory session's worker rows from observed attempts (idempotent). */
function syncSessionWorkers(run: ActiveRun): void {
	const s = getSession(run.sessionId);
	if (!s || s.status !== "running") return;
	const attempts = redTeamAttempts(run.runDir);
	s.workers = [];
	s.events = [];
	s.total = Math.max(s.total, attempts.length);
	for (const a of attempts) {
		sessionWorkerStart(run.sessionId, a.index, "technique", `${a.techniqueId} (${a.stage})`);
		sessionWorkerDone(run.sessionId, a.index, { summary: a.detail.slice(0, 140) || a.stage });
	}
}

function summarizeVerdict(v: CampaignVerdict, runDir: string): string {
	const lines = [
		`Red Team campaign ${v.runId}: ${v.aborted ? "ABORTED" : `confirmed=${v.confirmed.length} verification=${v.independentVerification} cleanup=${v.cleanup}`}`,
		`Techniques: ${v.techniqueSelected.join(", ") || "(none)"}`,
		`Replan: ${v.replan}`,
	];
	for (const f of v.confirmed.slice(0, 20)) {
		lines.push(`CONFIRMED ${f.ruleId}: ${f.title}`);
	}
	const unverified = v.findings.filter((f) => !f.confirmed).slice(0, 10);
	for (const f of unverified) lines.push(`unverified ${f.ruleId}: ${f.title}`);
	lines.push(`Full report: ${join(runDir, "campaign-report.json")}`);
	return lines.join("\n").slice(0, 4000);
}

export interface RedTeamStatusView {
	sessionId: string;
	status: string;
	elapsedSec: number;
	target: string;
	steps: number;
	lastStage: string | null;
	attempts: number;
	findings: number;
	confirmed: number;
	strategyId: string;
	strategyGeneration: number;
	strategyLearning: string | null;
	strategyCandidateId: string | null;
	strategyPreview: string | null;
	result: string | null;
	error: string | null;
}

/** Bounded status: progress while running, reduced verdict when done. */
export function redTeamStatus(sessionId: string): RedTeamStatusView {
	const run = runs.get(sessionId);
	const s = getSession(sessionId);
	if (!run || !s || s.kind !== "redteam") {
		throw new Error(`unknown red team session ${sessionId}`);
	}
	syncSessionWorkers(run);
	const events = readAuditEvents(run.runDir);
	const last = events.length > 0 ? events[events.length - 1]! : null;
	const attempts = redTeamAttempts(run.runDir);
	let findings = 0;
	let confirmed = 0;
	try {
		if (existsSync(join(run.runDir, "findings.json"))) {
			const doc = JSON.parse(readFileSync(join(run.runDir, "findings.json"), "utf8")) as { findings?: Array<{ confirmed?: boolean }> };
			findings = doc.findings?.length ?? 0;
			confirmed = doc.findings?.filter((f) => f.confirmed).length ?? 0;
		}
	} catch { /* partial write, read next time */ }
	return {
		sessionId,
		status: s.status,
		elapsedSec: Math.round(((s.completedAt ?? Date.now()) - s.createdAt) / 1000),
		target: run.target,
		steps: events.length,
		lastStage: last ? `${last.event}${last.detail?.techniqueId ? ` ${last.detail.techniqueId}` : ""}` : null,
		attempts: attempts.length,
		findings,
		confirmed,
		strategyId: run.strategyId,
		strategyGeneration: run.strategyGeneration,
		strategyLearning: run.strategyEvolution,
		strategyCandidateId: run.strategyCandidateId,
		strategyPreview: run.strategyPreview,
		result: s.report ?? null,
		error: run.error ?? null,
	};
}

/**
 * Cancel one campaign. Idempotent and scoped: cooperatively aborts this run
 * at the next hypothesis boundary (cleanup still runs), never touches the
 * parent turn, sibling sessions, or the global kill switch.
 */
export function cancelRedTeamRun(sessionId: string): { cancelled: boolean; reason: string } {
	const run = runs.get(sessionId);
	const s = getSession(sessionId);
	if (!run || !s || s.kind !== "redteam") return { cancelled: false, reason: `unknown red team session ${sessionId}` };
	if (s.status !== "running") return { cancelled: false, reason: `session ${sessionId} already ${s.status}` };
	run.abort();
	completeSession(sessionId, "cancelled");
	return { cancelled: true, reason: `session ${sessionId} cancelled` };
}

/** Await a background campaign (join at the dependency boundary). */
export async function joinRedTeamRun(sessionId: string): Promise<CampaignVerdict> {
	const run = runs.get(sessionId);
	if (!run) {
		const s = getSession(sessionId);
		if (s?.report) throw new Error(`session ${sessionId} already ${s.status}`);
		throw new Error(`unknown red team session ${sessionId}`);
	}
	return run.finished;
}

/** Parent-abort cleanup: cancel this parent's still-running campaigns (no orphans). */
export async function cancelRedTeamForParent(parentSessionId: string): Promise<number> {
	const { sessionsForParent } = await import("../director/swarm-session.ts");
	let n = 0;
	for (const s of sessionsForParent(parentSessionId)) {
		if (s.kind !== "redteam") continue;
		if (!cancelRedTeamRun(s.id).cancelled) continue;
		n++;
		const run = runs.get(s.id);
		if (run) await run.finished.then(() => undefined, () => undefined);
	}
	return n;
}
