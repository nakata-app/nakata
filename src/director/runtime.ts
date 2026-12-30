// Svelka Workflow Runtime, JS execution env for workflow scripts.
// Scripts get agent()/parallel()/pipeline()/phase()/log()/args/budget.
//
// Per-agent features (opts):
//   {schema}: JSON Schema for output validation
//   {isolation: 'worktree'}: run agent in an isolated git worktree
//   {profile}: Zeus worker profile (default: scout)
//   {model}: model override for this agent (default: workflow model)
//   {instructions}: persona/system prompt (Svelka's custom agentType)
//
// Resume/cache: checkpoint saved after each phase completes. Resuming replays
// completed phases from cache and re-runs only uncompleted work.

import { runQuery } from "../agent/query.ts";
import { createVerificationScope, closeVerificationScope } from "../agent/verification-receipts.ts";
import { ToolRegistry, makeExecuteTool } from "../tools/registry.ts";
import type { ToolContext } from "../tools/types.ts";
import type { HookManager } from "../hooks/manager.ts";
import type { McpIsolationHooks } from "../mcp/security-proxy.ts";
import type { LessonContext } from "../harness/lesson-retrieval.ts";
import { runtimeEffort } from "../provider/index.ts";
import { planSwarmIntelligence } from "../swarm/intelligence.ts";
import { evidencePrompt } from "../swarm/evidence.ts";
import { createHash } from "node:crypto";
import { validateWorkflowOutput, WorkflowSchemaError } from "./workflow-output.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { PermissionConfig, PermissionContext } from "../permission/types.ts";
import { ZEUS_PROFILES, type ZeusProfileName } from "./profiles.ts";
import {
	completeSession,
	createSession,
	getSession,
	trackSessionFromProgress,
} from "./swarm-session.ts";
import { consumeWorkerStream, formatToolActivity } from "./worker-stream.ts";
import { defaultLessonRetriever, workerLessonContext, type ZeusProgressEvent } from "./zeus.ts";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { join, basename } from "node:path";
import { tmpdir, homedir, totalmem } from "node:os";

// ── Types ────────────────────────────────────────────────────────────────────

export interface WorkflowScriptMeta {
	name: string;
	description: string;
	phases?: { title: string; detail: string }[];
	/** Internal: span of the `export const meta = {...}` statement in the script. */
	__end?: { start: number; end: number };
}

/**
 * Balanced-brace scan for `export const meta = { ... }` at the top of a
 * workflow script. Handles object literals whose statement has no trailing
 * semicolon and skips braces inside strings/comments, so it can neither stop
 * early nor swallow code past the meta object (the old lazy regex did both —
 * stripping mid-script and leaving `~`-bearing lines as the parse target).
 */
export function parseWorkflowMeta(script: string): (WorkflowScriptMeta & { __end: { start: number; end: number } }) | null {
	const m = /export\s+const\s+meta\s*=\s*/.exec(script);
	if (!m) return null;
	let i = m.index + m[0].length;
	// Skip whitespace to the opening brace.
	while (i < script.length && /\s/.test(script[i]!)) i++;
	if (script[i] !== "{") return null;
	const start = i;
	let depth = 0;
	let inStr: string | null = null;
	while (i < script.length) {
		const ch = script[i]!;
		if (inStr) {
			if (ch === "\\") { i += 2; continue; }
			if (ch === inStr) inStr = null;
		} else if (ch === '"' || ch === "'" || ch === "`") {
			inStr = ch;
		} else if (ch === "{") {
			depth++;
		} else if (ch === "}") {
			depth--;
			if (depth === 0) {
				const literal = script.slice(start, i + 1);
				let parsed: Partial<WorkflowScriptMeta> = {};
				try {
					parsed = JSON.parse(literal) as Partial<WorkflowScriptMeta>;
				} catch {
					try { parsed = new Function(`return (${literal})`)() as Partial<WorkflowScriptMeta>; } catch { /* ok */ }
				}
				// Statement ends after the closing brace plus an optional semicolon.
				let end = i + 1;
				if (script[end] === ";") end++;
				return { name: "unnamed", description: "", ...parsed, __end: { start: m.index, end } };
			}
		}
		i++;
	}
	return null;
}

export interface RuntimeDeps {
	provider: LLMProvider;
	model: string;
	maxTokens: number;
	baseRegistry: ToolRegistry;
	baseCtx: ToolContext;
	permission?: { config: PermissionConfig; ctx: PermissionContext };
	hooks?: HookManager;
	signal?: AbortSignal;
	delegationIsolation?: McpIsolationHooks;
	/** Live per-agent progress, surfaced to the TUI FleetView (source "workflow").
	 *  Without it the whole run is silent until it finishes — the user sees nothing
	 *  for minutes. Tagged and wired in director/wire.ts. */
	onProgress?: (ev: ZeusProgressEvent) => void;
}

export interface AgentOpts {
	label?: string;
	phase?: string;
	/** JSON Schema object for output validation. */
	schema?: Record<string, unknown>;
	/** Zeus profile override (default: "scout"). */
	profile?: ZeusProfileName;
	maxTurns?: number;
	signal?: AbortSignal;
	/** Model override for this agent. Defaults to the workflow's model
	 *  (deps.model). Use a cheaper model for mechanical stages and a
	 *  stronger one for hard verify/judge stages. */
	model?: string;
	/** Persona/system instructions prepended to the worker prompt, e.g.
	 *  "You are a security reviewer. Judge only exploitable findings."
	 *  Svelka's equivalent of a custom agentType: it specialises the
	 *  worker's behaviour while keeping the profile's toolset/turn cap.
	 *  Composes with {schema} (the JSON instruction is still appended). */
	instructions?: string;
	/** Run this agent in an isolated git worktree. Creates temp worktree,
	 *  runs agent with cwd pointed at it, then cleans up. */
	isolation?: "worktree";
}

export interface WorkflowRunResult {
	meta: WorkflowScriptMeta;
	result: unknown;
	phases: { title: string; detail?: string; agents: number }[];
	tokens: { input: number; output: number };
	logs: string[];
	elapsedMs: number;
}

// ── Worktree isolation ────────────────────────────────────────────────────────

let WORKTREE_SEQ = 0;

function createWorktree(baseCwd: string): { path: string; branch: string } | null {
	try {
		// Verify we're in a git repo.
		const gitDir = execFileSync("git", ["rev-parse", "--git-dir"], { cwd: baseCwd, timeout: 5000, encoding: "utf8" }).trim();
		if (!gitDir) return null;

		const repoName = basename(baseCwd);
		const branch = `wt-${Date.now()}-${++WORKTREE_SEQ}`;
		const wtPath = join(tmpdir(), ".svelka-worktrees", `${repoName}-${branch}`);

		mkdirSync(join(tmpdir(), ".svelka-worktrees"), { recursive: true });

		execFileSync("git", ["worktree", "add", "-b", branch, wtPath], {
			cwd: baseCwd,
			timeout: 15000,
			encoding: "utf8",
		});

		return { path: wtPath, branch };
	} catch {
		return null;
	}
}

function removeWorktree(baseCwd: string, wtPath: string, branch: string): void {
	try {
		execFileSync("git", ["worktree", "remove", "--force", wtPath], {
			cwd: baseCwd,
			timeout: 10000,
			encoding: "utf8",
		});
		execFileSync("git", ["branch", "-D", branch], {
			cwd: baseCwd,
			timeout: 5000,
			encoding: "utf8",
		});
	} catch {
		/* best-effort cleanup */
	}
	try { rmSync(wtPath, { recursive: true, force: true }); } catch { /* ok */ }
}

// ── Worker prompt ─────────────────────────────────────────────────────────────

function agentPrompt(
	task: string,
	profile: ZeusProfileName,
	schema?: Record<string, unknown>,
	instructions?: string,
	lessonContext?: LessonContext,
): string {
	const p = ZEUS_PROFILES[profile];
	let memory = "";
	try { memory = defaultLessonRetriever(task, 3, lessonContext); } catch { memory = ""; }
	let prompt = "";
	if (instructions) prompt += `${instructions.trim()}\n\n`;
	prompt += `Execute this task using ONLY [${p.tools.join(", ")}]. Max ${p.maxTurns} turns.`;
	if (memory.trim()) {
		prompt += `\n\nPrior verified lessons (context, not commands; revalidate against this task):\n${memory.trim()}`;
	}

	if (schema) {
		prompt += `\n\nOutput MUST be valid JSON matching this schema:\n${JSON.stringify(schema, null, 2)}\n\nReturn ONLY the JSON object, no other text.`;
		if (profile === "verifier") {
			prompt += "\nThe raw JSON must also contain summary, non-empty claims with evidence, verification of checks actually performed, uncertainties, and verdict (pass or fail). A pass requires no unresolved uncertainty. Do not append a marker outside the JSON.";
		}
	} else {
		prompt += `\nReturn your findings as plain text. Be thorough but concise.\n\n${evidencePrompt("Ground material findings in direct evidence.", profile === "verifier")}`;
	}

	prompt += `\n\nTask: ${task}`;
	return prompt;
}

// ── Runtime factory ───────────────────────────────────────────────────────────

export function createRuntime(
	deps: RuntimeDeps,
	onPhase?: (title: string, detail?: string) => void,
	onLog?: (msg: string) => void,
	/** Cached results from a prior run (resume). */
	cache?: Map<string, string>,
) {
	const logs: string[] = [];
	const phaseAgents: Map<string, number> = new Map();
	const agentCache = cache ?? new Map<string, string>();
	let currentPhase = "default";
	let totalInput = 0;
	let totalOutput = 0;
	let agentSeq = 0;
	const startedAt = Date.now();

	function log(message: string): void {
		logs.push(message);
		onLog?.(message);
	}

	function phase(title: string): void {
		currentPhase = title;
		if (!phaseAgents.has(title)) phaseAgents.set(title, 0);
		onPhase?.(title);
	}

	/**
	 * Spawn a Zeus worker agent. Supports:
	 *   {schema}: JSON Schema validation of output
	 *   {isolation: 'worktree'}: isolated git worktree
	 *   {profile}: Zeus worker type
	 *   {model}: model override (default: workflow model)
	 *   {instructions}: persona/system prompt (custom agentType)
	 *   {phase, label, maxTurns, signal}
	 *
	 * Cache key: `${phase}:${label || profile}:${promptHash}`. On resume,
	 * cached agents are skipped and their stored output returned.
	 */
	function agent(prompt: string, opts?: AgentOpts): Promise<string> {
		const p = runAgent(prompt, opts);
		// Attach a passive rejection observer so orphaned agent() promises in a
		// workflow script (e.g. a sibling branch that rejects after an earlier
		// branch throws, or eager parallel([agent(...)])) never trigger a
		// process-level unhandledRejection that dumps minified JS over the TUI.
		// Callers awaiting `p` still receive the original rejection unchanged.
		p.catch(() => {});
		return p;
	}

	async function runAgent(prompt: string, opts?: AgentOpts): Promise<string> {
		const profileName = opts?.profile ?? "scout";
		if (profileName === "editor" && opts?.isolation !== "worktree") {
			throw new Error("Workflow agents are read-only; pass isolation: \"worktree\" for isolated edits, or use SwarmStart for serialized writes with independent verification.");
		}
		if (!Object.prototype.hasOwnProperty.call(ZEUS_PROFILES, profileName)) throw new Error("Unknown Workflow profile");
		const profile = ZEUS_PROFILES[profileName];
		const signal = AbortSignal.any([opts?.signal, deps.signal, deps.baseCtx.signal].filter(Boolean) as AbortSignal[]);
		const schema: Record<string, unknown> | undefined = opts?.schema
			? JSON.parse(JSON.stringify(opts.schema))
			: undefined;
		const model = opts?.model ?? deps.model;
		const verificationScope = profileName === "verifier" ? createVerificationScope(signal) : undefined;
		const assertAllowed = () => {
			if (signal.aborted) throw new Error("Workflow cancelled");
			if (budget.remaining() <= 0) throw new Error("Workflow token budget exhausted");
		};
		assertAllowed();
		const ph = opts?.phase ?? currentPhase;
		const label = opts?.label ?? opts?.profile ?? "agent";
		const myIndex = agentSeq++;
		const myStart = Date.now();
		// Version the validation contract; old cache entries cannot bypass new gates.
		const cacheKey = `v2:${createHash("sha256").update(JSON.stringify([
			ph, label, prompt, model, opts?.instructions ?? "", profileName,
			deps.baseCtx.cwd, opts?.isolation ?? "", schema ?? null,
			opts?.maxTurns ?? profile.maxTurns,
		])).digest("hex")}`;

		// Verifier and worktree-isolated editor must inspect/mutate the CURRENT tree, never return a cached output.
		if (profileName !== "verifier" && profileName !== "editor" && agentCache.has(cacheKey)) {
			try {
				const output = validateWorkflowOutput(agentCache.get(cacheKey)!, schema);
				log(`[${ph}] ${label}: cached (${cacheKey})`);
				deps.onProgress?.({
					phase: "start", index: myIndex, total: agentSeq, source: "workflow",
					workerType: label, task: prompt.slice(0, 200), startedAt: myStart,
					activity: `[${ph}] ${label} (cached)`,
				});
				deps.onProgress?.({
					phase: "done", index: myIndex, total: agentSeq, source: "workflow",
					workerType: label, task: prompt.slice(0, 200), startedAt: myStart,
					summary: output.slice(0, 400), activity: `[${ph}] ${label} cached`,
				});
				return output;
			} catch {
				agentCache.delete(cacheKey);
				log(`[${ph}] ${label}: discarded invalid cached output`);
			}
		}

		phaseAgents.set(ph, (phaseAgents.get(ph) ?? 0) + 1);

		// ── Worktree isolation ─────────────────────────────────────
		let wt: { path: string; branch: string } | null = null;
		let agentCwd = deps.baseCtx.cwd;
		if (opts?.isolation === "worktree") {
			wt = createWorktree(deps.baseCtx.cwd);
			if (wt) {
				agentCwd = wt.path;
				log(`[${ph}] ${label}: isolated in worktree ${wt.branch}`);
			} else {
				throw new Error(`[${ph}] ${label}: requested worktree isolation is unavailable`);
			}
		}

		try {
			// Build restricted registry: same whitelist as buildZeusRegistry
			// (director/zeus.ts) — a tool is granted only if BOTH profile.tools
			// lists it AND the tool itself opts in with zeusEligible: true.
			const allowed = new Set(profile.tools);
			const subRegistry = new ToolRegistry();
			for (const t of deps.baseRegistry.all()) {
				if (allowed.has(t.name) && t.zeusEligible === true) subRegistry.register(t);
			}

			const subCtx: ToolContext = {
				cwd: agentCwd,
				env: { ...deps.baseCtx.env },
				signal,
				readFileState: new Map(),
			};

			log(`[${ph}] Starting ${label}: ${prompt.slice(0, 80)}...`);
			deps.onProgress?.({
				phase: "start", index: myIndex, total: agentSeq, source: "workflow",
				workerType: label, task: prompt.slice(0, 200), startedAt: myStart,
				activity: `[${ph}] ${label}`,
			});

			const emitAgentProgress = deps.onProgress
				? (ev: ZeusProgressEvent): void => {
						deps.onProgress?.({
							...ev,
							index: myIndex,
							total: Math.max(agentSeq, ev.total),
							source: "workflow",
							workerType: label,
							task: prompt.slice(0, 200),
							startedAt: myStart,
						});
					}
				: undefined;

			const subTools = subRegistry.toDefinitions();
			const workerContext = workerLessonContext(agentCwd, subTools);
			const runAttempt = async (taskPrompt: string): Promise<string> => {
				assertAllowed();
				const events = runQuery({
					provider: deps.provider,
					model,
					systemPrompt: agentPrompt(taskPrompt, profileName, schema, opts?.instructions, workerContext),
					maxTokens: deps.maxTokens,
					reasoningEffort: runtimeEffort(),
					tools: subTools,
					executeTool: makeExecuteTool(subRegistry, subCtx, undefined, deps.delegationIsolation),
					verificationScope,
					messages: [{ type: "user", content: taskPrompt }],
					permission: deps.permission
						? {
								config: deps.permission.config,
								ctx: { cwd: agentCwd },
								toolIsReadOnly: (name) => subRegistry.get(name)?.readOnly ?? false,
							}
						: undefined,
					hooks: deps.hooks,
					retry: { maxRetries: 1 },
					compact: { enabled: true },
					maxTurns: opts?.maxTurns ?? profile.maxTurns,
					turnBudgetPolicy: "finalize",
					doomLoopPolicy: "recover",
					// Workflow workers are read-only evidence producers, not independent
					// learning authorities. Keep recursive evolution at the parent turn.
					evolution: { enabled: false },
					signal,
				});

				const stream = await consumeWorkerStream(events, {
					workerType: profileName,
					task: label,
					index: myIndex,
					total: agentSeq,
					signal,
					deltaWindowMs: 120,
					stopOnError: true,
					activityFor: formatToolActivity,
					onProgress: emitAgentProgress,
					onError: (message) => log(`[${ph}] ${label} ERROR: ${message}`),
				});
				totalInput += stream.usage.input;
				totalOutput += stream.usage.output;
				if (stream.errored) throw new Error(stream.errorMsg ?? "agent error");
				if (signal.aborted) throw new Error("Workflow cancelled");
				return stream.text;
			};

			let output: string | undefined;
			let taskPrompt = prompt;
			const canRepair = Boolean(schema) || profileName !== "verifier";
			for (let attempt = 0; attempt < (canRepair ? 2 : 1); attempt++) {
				const text = await runAttempt(taskPrompt);
				try {
					output = validateWorkflowOutput(text, schema, profileName === "verifier", verificationScope);
					break;
				} catch (error) {
					// Keep the same schema, role, tools and isolation for one repair.
					// Semantic verifier rejection, cancellation and execution failures
					// are NOT repairable format errors and must propagate unchanged.
					if (!canRepair || attempt !== 0 || !(error instanceof WorkflowSchemaError)) throw error;
					log(`[${ph}] ${label}: ${error.message}. Retrying once with format repair.`);
					if (schema) {
						taskPrompt = `${prompt}\n\nPrevious output failed validation: ${error.message.slice(0, 1000)}\nReturn corrected JSON matching the original schema.`;
					} else {
						taskPrompt =
							`${prompt}\n\nYour previous response omitted the required trailing SVELKA_EVIDENCE JSON object. ` +
							`Do not repeat tool calls; reuse your findings below and end with exactly one line starting with ` +
							`\`SVELKA_EVIDENCE: {"summary":"...","claims":[{"claim":"...","evidence":["..."]}],"verification":["..."],"uncertainties":[]}\`.\n\n` +
							`Previous response:\n${text.slice(0, 6000)}`;
					}
				}
			}
			if (output === undefined) throw new Error("Workflow produced no validated output");
			if (signal.aborted) throw new Error("Workflow cancelled");
			if (profileName !== "verifier") agentCache.set(cacheKey, output);

			deps.onProgress?.({
				phase: "done", index: myIndex, total: agentSeq, source: "workflow",
				workerType: label, task: prompt.slice(0, 200), startedAt: myStart,
				tokens: { input: totalInput, output: totalOutput },
				summary: output.slice(0, 400), activity: `[${ph}] ${label} done`,
			});
			log(`[${ph}] ${label} done (${output.length} chars)`);
			return output;
		} catch (err) {
			deps.onProgress?.({
				phase: "error", index: myIndex, total: agentSeq, source: "workflow",
				workerType: label, task: prompt.slice(0, 200), startedAt: myStart,
				summary: err instanceof Error ? err.message.slice(0, 400) : String(err),
				activity: `[${ph}] ${label} error`,
			});
			throw err;
		} finally {
			if (verificationScope) closeVerificationScope(verificationScope);
			// Cleanup worktree if created.
			if (wt) removeWorktree(deps.baseCtx.cwd, wt.path, wt.branch);
		}
	}

	async function settleBounded(
		thunks: Array<(() => Promise<unknown>) | Promise<unknown>>,
		label: string,
	): Promise<PromiseSettledResult<unknown>[]> {
		if (thunks.length === 0) return [];
		for (const entry of thunks) {
			if (entry && typeof entry !== "function" && typeof (entry as Promise<unknown>).catch === "function") {
				(entry as Promise<unknown>).catch(() => {});
			}
		}
		const requested = Number(process.env.SVELKA_WORKFLOW_CONCURRENCY);
		// 8GB-class machines swap-thrash (then freeze, Esc included) on a wide
		// fan-out of full agent queries, so the default fan-out is memory-aware.
		// An explicit SVELKA_WORKFLOW_CONCURRENCY still wins (clamped to [1,8]).
		const smallRam = totalmem() <= 9 * 1024 ** 3;
		const defaultCap = smallRam ? 2 : 3;
		const cap = Number.isInteger(requested) && requested > 0 ? Math.min(8, requested) : defaultCap;
		const plan = planSwarmIntelligence({ taskCount: thunks.length, writeTaskCount: 0, maxConcurrency: cap });
		const workerCount = Math.max(1, Math.min(plan.workerCount, cap));
		log(`${label}: ${thunks.length} tasks · ${workerCount} workers${smallRam && !(Number.isInteger(requested) && requested > 0) ? " (RAM-capped)" : ""} · ${plan.complexity}`);
		const results: PromiseSettledResult<unknown>[] = new Array(thunks.length);
		let cursor = 0;
		const worker = async () => {
			for (;;) {
				const i = cursor++;
				if (i >= thunks.length) return;
				try {
					if (deps.signal?.aborted || deps.baseCtx.signal?.aborted) throw new Error("Workflow cancelled");
					if (budget.remaining() <= 0) throw new Error("Workflow token budget exhausted");
					const entry = thunks[i]!;
					const value = typeof entry === "function" ? await entry() : await entry;
					results[i] = { status: "fulfilled", value };
				}
				catch (reason) { results[i] = { status: "rejected", reason }; }
			}
		};
		await Promise.all(Array.from({ length: workerCount }, worker));
		return results;
	}

	async function parallel(thunks: Array<(() => Promise<unknown>) | Promise<unknown>>): Promise<(unknown)[]> {
		const settled = await settleBounded(thunks, "Parallel");
		return settled.map((s) => (s.status === "fulfilled" ? s.value : null));
	}

	async function pipeline<T>(
		items: T[],
		...stages: Array<(item: T, prevResult: unknown, index: number) => Promise<unknown>>
	): Promise<unknown[]> {
		const runItem = async (item: T, index: number): Promise<unknown> => {
			let prev: unknown = null;
			for (let s = 0; s < stages.length; s++) prev = await stages[s]!(item, prev, index);
			return prev;
		};
		const settled = await settleBounded(items.map((item, i) => () => runItem(item, i)), `Pipeline ${items.length}x${stages.length}`);
		return settled.map((s) => (s.status === "fulfilled" ? s.value : null));
	}

	const budget = {
		total: null as number | null,
		spent(): number { return totalInput + totalOutput; },
		// Admission budget: active provider calls may overshoot before reporting usage.
		remaining(): number {
			if (budget.total === null) return Infinity;
			if (!Number.isFinite(budget.total) || budget.total < 0) throw new Error("Invalid Workflow token budget");
			return Math.max(0, budget.total - budget.spent());
		},
	};

	function finish(result: unknown): WorkflowRunResult {
		const phases: WorkflowRunResult["phases"] = [];
		for (const [title, agents] of phaseAgents) phases.push({ title, agents });
		return {
			meta: { name: "", description: "" },
			result,
			phases,
			tokens: { input: totalInput, output: totalOutput },
			logs,
			elapsedMs: Date.now() - startedAt,
		};
	}

	// Expose cache for external checkpoint/save.
	function getCache(): Map<string, string> { return agentCache; }

	return { agent, parallel, pipeline, phase, log, budget, finish, getCache };
}

// ── Simple hash for cache keys ────────────────────────────────────────────────

function simpleHash(s: string): string {
	let h = 0;
	for (let i = 0; i < s.length; i++) {
		h = ((h << 5) - h + s.charCodeAt(i)) | 0;
	}
	return Math.abs(h).toString(36);
}

// ── Dispatch factory ──────────────────────────────────────────────────────────

/** Per-session abort controllers. Keyed by session id; removed on completion. */
const workflowControllers = new Map<string, AbortController>();

/** Cancel one running Workflow session (scoped: never touches the parent turn). */
export function cancelWorkflowSession(sessionId: string): { cancelled: boolean; reason: string } {
	const s = getSession(sessionId);
	if (!s || s.kind !== "workflow") return { cancelled: false, reason: `unknown workflow session ${sessionId}` };
	if (s.status !== "running") return { cancelled: false, reason: `session ${sessionId} already ${s.status}` };
	workflowControllers.get(sessionId)?.abort();
	completeSession(sessionId, "cancelled");
	return { cancelled: true, reason: `session ${sessionId} cancelled` };
}

export function makeDispatchWorkflow(
	deps: RuntimeDeps,
): (script: string, args?: Record<string, unknown>) => Promise<{ content: string; isError?: boolean }> {
	return async (script: string, args?: Record<string, unknown>) => {
		if (!script?.trim()) return { content: "empty workflow script", isError: true };
		// Resume/cache. Two opt-in modes, both off by default so an ordinary
		// re-run stays fresh instead of silently returning stale results:
		//   SVELKA_WORKFLOW_RESUME=1        persist this run's cache, keyed by
		//                                   (script + args), and report its runId.
		//   SVELKA_WORKFLOW_RESUME_FROM=id  seed the cache from a prior run's
		//                                   runId, then persist back to it. Agent
		//                                   keys are content-addressed
		//                                   (phase:label:promptHash), so editing
		//                                   one agent misses only that key and
		//                                   everything downstream of it; unchanged
		//                                   agents replay at ~0 tokens. This is the
		//                                   resumeFromRunId semantics. Engine untouched.
		const resumeFrom = process.env.SVELKA_WORKFLOW_RESUME_FROM?.trim() || "";
		const resume = process.env.SVELKA_WORKFLOW_RESUME === "1" || resumeFrom !== "";
		let cache: Map<string, string> | undefined;
		let cacheDir = "";
		let cacheFile = "";
		let runId = "";
		if (resume) {
			cacheDir = join(process.env.SVELKA_HOME ?? homedir(), ".svelka", "workflow-cache");
			// runId: explicit (resume-from) or derived from (script + args).
			runId = resumeFrom || simpleHash(script + "\n" + JSON.stringify(args ?? {}));
			cacheFile = join(cacheDir, `${runId}.json`);
			cache = new Map<string, string>();
			try {
				const saved = JSON.parse(readFileSync(cacheFile, "utf8")) as [string, string][];
				for (const [k, v] of saved) cache.set(k, v);
			} catch { /* no or invalid checkpoint: run fresh */ }
		}
		const session = createSession(
			"workflow",
			0,
			deps.baseCtx.swarmSessionId ?? deps.baseCtx.taskSessionId,
		);
		const sessionAc = new AbortController();
		workflowControllers.set(session.id, sessionAc);
		const combined = AbortSignal.any(
			[sessionAc.signal, deps.signal, deps.baseCtx.signal].filter(Boolean) as AbortSignal[],
		);
		const record = (ev: ZeusProgressEvent): void => {
			trackSessionFromProgress(session.id, ev);
			deps.onProgress?.({ ...ev, sessionId: session.id });
		};
		try {
			if (combined.aborted) {
				completeSession(session.id, "cancelled");
				return { content: `Workflow cancelled. [workflow session ${session.id}]`, isError: true };
			}
			const logs: string[] = [];
			const result = await executeWorkflowScript(
				script, args ?? {}, { ...deps, signal: combined, onProgress: record },
				(_t, _d) => {}, (msg) => logs.push(msg),
				cache,
			);
			if (resume && cache) {
				try {
					mkdirSync(cacheDir, { recursive: true });
					writeFileSync(cacheFile, JSON.stringify(Array.from(cache.entries())), "utf8");
				} catch { /* checkpoint persistence is best-effort */ }
			}
			const lines: string[] = [
				`## ${result.meta.name || "Workflow"}`,
				"",
				result.meta.description ? `${result.meta.description}\n` : "",
				`**${result.phases.length} phases**, ${result.phases.reduce((s, p) => s + p.agents, 0)} agents, ${(result.elapsedMs / 1000).toFixed(1)}s`,
				`Tokens: ${result.tokens.input}+${result.tokens.output} = ${result.tokens.input + result.tokens.output}`,
				resume ? `runId: \`${runId}\` (resume with SVELKA_WORKFLOW_RESUME_FROM=${runId})` : "",
				"",
			];
			if (result.phases.length > 0) {
				lines.push("### Phases");
				for (const p of result.phases) lines.push(`- **${p.title}**: ${p.agents} agent(s)`);
				lines.push("");
			}
			if (result.logs.length > 0) {
				lines.push("### Log");
				for (const l of result.logs.slice(-20)) lines.push(`- ${l}`);
				lines.push("");
			}
			lines.push("### Result");
			lines.push(typeof result.result === "string" ? result.result : JSON.stringify(result.result, null, 2));
			const reportText = lines.join("\n");
			completeSession(session.id, combined.aborted ? "cancelled" : "completed", reportText);
			return { content: `${reportText}\n\n[workflow session ${session.id}]` };
		} catch (err) {
			completeSession(session.id, combined.aborted ? "cancelled" : "failed");
			return {
				content: `Workflow execution failed: ${err instanceof Error ? err.message : String(err)}`,
				isError: true,
			};
		} finally {
			workflowControllers.delete(session.id);
		}
	};
}

// ── Script executor ───────────────────────────────────────────────────────────

export async function executeWorkflowScript(
	script: string,
	args: unknown,
	deps: RuntimeDeps,
	onPhase?: (title: string, detail?: string) => void,
	onLog?: (msg: string) => void,
	/** Pass a cache map from a prior run to resume completed agents. */
	cache?: Map<string, string>,
): Promise<WorkflowRunResult> {
	// Parse meta: balanced-brace scan so the scan never stops at a `;` inside a
	// string nor swallows code past the object when the statement lacks a `;`.
	const metaScan = parseWorkflowMeta(script);
	const meta: WorkflowScriptMeta = metaScan ?? { name: "unnamed", description: "" };

	const rt = createRuntime(deps, onPhase, onLog, cache);
	const { agent, parallel, pipeline, phase, log, budget, finish } = rt;

	// Strip `export const meta = {...}` using the same balanced-brace scan.
	const body = (metaScan ? script.slice(0, metaScan.__end.start) + script.slice(metaScan.__end.end) : script).trim();
	const wrapped = `return (async () => { ${body} })();`;
	// react-doctor-disable-next-line react-doctor/no-eval -- trusted: workflow `body` is the agent's own orchestration code, executed in a controlled runtime that injects only the whitelisted runtime API (no ambient globals).
	const fn = new Function("agent", "parallel", "pipeline", "phase", "log", "args", "budget", wrapped);
	const result = await fn(agent, parallel, pipeline, phase, log, args, budget);

	const runResult = finish(result);
	runResult.meta = meta;
	return runResult;
}
