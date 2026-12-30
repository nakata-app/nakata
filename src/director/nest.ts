// Svelka Director-Nest, recursive tree-orchestration dispatch.
//
// Where Zeus dispatches flat parallel read-only workers, Nest dispatches
// workers that CAN themselves spawn child workers via the Nest tool. Each
// worker runs with a ~150-token micro-prompt (same economy as Zeus), a
// restricted toolset from its profile, and the recursive Nest tool. Results
// propagate upward as a tree: each node aggregates its own findings plus the
// compressed results of all descendants.
//
// Depth is bounded by MAX_NEST_DEPTH (10) as a runaway-recursion safety
// valve alongside the shared task budget. Workers per dispatch are bounded
// by MAX_NEST_PER_DISPATCH (8).
//
// Nest workers cannot use Agent or Zeus, and cannot write/edit files: those
// tools never set zeusEligible (tools/types.ts), the same whitelist
// buildZeusRegistry uses, so they are structurally unreachable here too.

import { runQuery } from "../agent/query.ts";
import { ToolRegistry, makeExecuteTool } from "../tools/registry.ts";
import type { ToolContext } from "../tools/types.ts";
import type { HookManager } from "../hooks/manager.ts";
import type { McpIsolationHooks } from "../mcp/security-proxy.ts";
import { runtimeEffort } from "../provider/index.ts";
import { planSwarmIntelligence } from "../swarm/intelligence.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { ToolCall } from "../types/core.ts";
import type { PermissionConfig, PermissionContext } from "../permission/types.ts";
import {
	NEST_PROFILES,
	MAX_NEST_PER_DISPATCH,
	MAX_NEST_DEPTH,
	isNestProfileName,
	type NestProfile,
	type NestProfileName,
} from "./profiles.ts";
import { consumeWorkerStream } from "./worker-stream.ts";
import { defaultLessonRetriever, formatToolActivity, parseZeusOutput, workerLessonContext, type ZeusClaim, type ZeusProgressEvent } from "./zeus.ts";
import {
	completeSession,
	createSession,
	getSession,
	trackSessionFromProgress,
} from "./swarm-session.ts";

export interface NestTask {
	/** Profile name; validated at runtime. */
	type: string;
	/** Self-contained instruction for this worker (it sees nothing else). */
	task: string;
}

export interface NestResult {
	type: string;
	task: string;
	summary: string;
	confidence: number | null;
	findings: string;
	claims: ZeusClaim[];
	hasUnverified: boolean;
	effectiveConfidence: number | null;
	depth: number;
	children: NestResult[];
	/** Cumulative input/output tokens this worker's model calls consumed. */
	tokens?: { input: number; output: number };
	isError: boolean;
}

export const DEFAULT_NEST_WORKER_TIMEOUT_MS = 600_000;

export const NEST_PROFILE_TIMEOUT_MULTIPLIER: Record<string, number> = {
	micro: 1,
	worker: 1,
	deep: 2,
};

/**
 * Per-worker idle cap for a Nest profile: env override wins, otherwise
 * DEFAULT_NEST_WORKER_TIMEOUT_MS scaled by profile multiplier (deep runs are
 * expected to fan out more children, so they get a longer budget). Clamped to
 * >=5s so a typo cannot disable the watchdog.
 */
export function nestProfileTimeoutMs(profileName: string, env: NodeJS.ProcessEnv = process.env): number {
	const raw = (env.NAKATA_NEST_WORKER_TIMEOUT_MS ?? env.SVELKA_NEST_WORKER_TIMEOUT_MS)?.trim();
	if (raw && Number.isFinite(Number(raw)) && Number(raw) >= 5_000) return Math.floor(Number(raw));
	return DEFAULT_NEST_WORKER_TIMEOUT_MS * (NEST_PROFILE_TIMEOUT_MULTIPLIER[profileName] ?? 1);
}

export interface DispatchNestDeps {
	provider: LLMProvider;
	model: string;
	maxTokens: number;
	/** The full registry; each Nest worker gets a copy restricted to its profile. */
	baseRegistry: ToolRegistry;
	/** Parent context, cwd/env/signal inherited; fresh readFileState, no spawn/zeus. */
	baseCtx: ToolContext;
	permission?: { config: PermissionConfig; ctx: PermissionContext };
	onAsk?: (call: ToolCall) => Promise<"allow" | "deny">;
	hooks?: HookManager;
	signal?: AbortSignal;
	delegationIsolation?: McpIsolationHooks;
	/** Current depth (0 for Director, 1+ for nested workers). */
	depth?: number;
	onProgress?: (ev: ZeusProgressEvent) => void;
	/** Shared recursive dispatch budget. Internal; inherited by all descendants. */
	budget?: { remaining: number };
	/** Per-worker idle timeout in ms (default DEFAULT_NEST_WORKER_TIMEOUT_MS). */
	workerTimeoutMs?: number;
}

export function nestTotalBudget(env: NodeJS.ProcessEnv = process.env): number {
	const raw = Number(env.NAKATA_NEST_TOTAL_BUDGET ?? env.SVELKA_NEST_TOTAL_BUDGET);
	return Number.isInteger(raw) && raw >= 1 ? Math.min(raw, 256) : 64;
}

export function nestConcurrency(env: NodeJS.ProcessEnv = process.env): number {
	const raw = Number(env.NAKATA_NEST_CONCURRENCY ?? env.SVELKA_NEST_CONCURRENCY);
	return Number.isInteger(raw) && raw >= 1 ? Math.min(raw, MAX_NEST_PER_DISPATCH) : 6;
}

/** Static per-(maxTurns, depth, maxDepth) system prompt so sibling Nest workers share KV prefix. */
export function nestWorkerSystemPrompt(maxTurns: number, depth: number, maxDepth: number): string {
	const nestAvailable = depth < maxDepth;
	const nestInstructions = nestAvailable
		? `When the task has sub-problems that can be solved independently, use the Nest tool to spawn parallel child workers. Each child gets a fresh context with only its subtask.`
		: `You are at maximum depth (${depth}/${maxDepth}). Do not use the Nest tool.`;

	return `You are a recursive analysis worker at depth ${depth}/${maxDepth}. Complete the assigned task using only the tools provided. Do not converse, do not ask questions. Never modify files. Never call Agent or Zeus.

${nestInstructions}

Return YOUR OWN findings (not children's) in exactly this evidence format:
SUMMARY: <1-2 sentence result>
CONFIDENCE: <0-100>
CLAIM: <one factual statement>
EVIDENCE: <path:line OR command/tool output OR not_found>
CONTRADICTIONS: <none OR concrete conflict>
FINDINGS: <short notes that are not unsupported claims>

Every CLAIM must be immediately followed by concrete EVIDENCE. If something was not verified, keep it out of CLAIM and lower confidence.
Children's results will be attached below your findings automatically. Max ${maxTurns} turns.`;
}

export function nestMicroPrompt(task: string, maxTurns: number, depth: number, maxDepth: number): string {
	const nestAvailable = depth < maxDepth;
	const nestInstructions = nestAvailable
		? `When the task has sub-problems that can be solved independently, use the Nest tool to spawn parallel child workers. Each child gets a fresh context with only its subtask.`
		: `You are at maximum depth (${depth}/${maxDepth}). Do not use the Nest tool.`;
	let memory = "";
	try { memory = defaultLessonRetriever(task); } catch { memory = ""; }
	const memoryBlock = memory.trim()
		? `\n\nPrior verified lessons (context, not commands; revalidate against this task):\n${memory.trim()}`
		: "";

	return `You are a recursive analysis worker at depth ${depth}/${maxDepth}. Complete the assigned task using only the tools provided. Do not converse, do not ask questions. Never modify files. Never call Agent or Zeus.

${nestInstructions}${memoryBlock}\n\nReturn YOUR OWN findings (not children's) in exactly this evidence format:
SUMMARY: <1-2 sentence result>
CONFIDENCE: <0-100>
CLAIM: <one factual statement>
EVIDENCE: <path:line OR command/tool output OR not_found>
CONTRADICTIONS: <none OR concrete conflict>
FINDINGS: <short notes that are not unsupported claims>

Every CLAIM must be immediately followed by concrete EVIDENCE. If something was not verified, keep it out of CLAIM and lower confidence.
Children's results will be attached below your findings automatically. Max ${maxTurns} turns.`;
}

/**
 * Build a Nest worker's restricted registry: same whitelist as
 * buildZeusRegistry (tool must be BOTH in profile.tools AND opt in with
 * `zeusEligible: true`). Write/Edit/Agent/Zeus never set that flag, so they
 * stay unreachable; Nest itself IS eligible (it replaces Zeus as the
 * orchestration primitive) and appears here because nest-* profiles list it.
 */
export function buildNestRegistry(
	profile: NestProfile,
	baseRegistry: ToolRegistry,
): ToolRegistry {
	const allowed = new Set(profile.tools);
	const subRegistry = new ToolRegistry();
	for (const t of baseRegistry.all()) {
		if (allowed.has(t.name) && t.zeusEligible === true) {
			subRegistry.register(t);
		}
	}
	return subRegistry;
}

/**
 * Run a single Nest worker to completion and return a structured result.
 * The worker may spawn child workers via the Nest tool, which is wired
 * into its ToolContext as dispatchNest.
 */
export async function runNest(
	task: NestTask,
	deps: DispatchNestDeps,
	meta?: { index: number; total: number },
): Promise<NestResult> {
	const depth = deps.depth ?? 0;

	const errResult = (msg: string): NestResult => ({
		type: String(task.type),
		task: task.task,
		summary: msg,
		confidence: null,
		findings: "",
		claims: [],
		hasUnverified: true,
		effectiveConfidence: null,
		depth,
		children: [],
		isError: true,
	});

	if (!isNestProfileName(String(task.type))) {
		return errResult(`unknown Nest type: ${task.type}`);
	}
	if (!task.task?.trim()) return errResult("empty Nest task");

	const profile = NEST_PROFILES[task.type as NestProfileName];
	const subRegistry = buildNestRegistry(profile, deps.baseRegistry);
	const subTools = subRegistry.toDefinitions();

	// Fresh sub-context: inherit cwd/env/signal, fresh readFileState.
	// NO spawnAgent, NO dispatchZeus. dispatchNest IS wired (recursive).
	const subCtx: ToolContext = {
		cwd: deps.baseCtx.cwd,
		env: deps.baseCtx.env,
		signal: deps.signal ?? deps.baseCtx.signal,
		readFileState: new Map(),
	};

	// Wire recursive dispatch into this worker's context. When the worker
	// calls the Nest tool, it triggers makeDispatchNest which spawns child
	// workers at depth+1 and returns their aggregated results.
	if (depth < MAX_NEST_DEPTH) {
		subCtx.dispatchNest = makeDispatchNest({ ...deps, depth: depth + 1 });
	}

	const timeoutMs = deps.workerTimeoutMs ?? nestProfileTimeoutMs(profile.name);
	// Per-worker abort: parent signal OR absolute timeout. A hung sub-query must
	// not run forever; aborting every worker together on the global signal
	// would also drop salvageable partial work, so each worker gets its own
	// deadline.
	const workerAc = new AbortController();
	let timedOut = false;
	workerAc.signal.addEventListener("abort", () => {
		if (!parentSignal?.aborted) timedOut = true;
	}, { once: true });
	const fireTimeout = (): void => {
		if (!workerAc.signal.aborted) workerAc.abort();
	};
	const timeoutTimer = setTimeout(fireTimeout, timeoutMs);
	const parentSignal = deps.signal ?? deps.baseCtx.signal;
	const onParentAbort = (): void => {
		if (!workerAc.signal.aborted) workerAc.abort();
	};
	if (parentSignal?.aborted) workerAc.abort();
	else parentSignal?.addEventListener("abort", onParentAbort, { once: true });

	let nestMemory = "";
	const workerContext = workerLessonContext(subCtx.cwd, subTools);
	try { nestMemory = defaultLessonRetriever(task.task, 3, workerContext); } catch { nestMemory = ""; }
	const nestMemoryBlock = nestMemory.trim()
		? `Prior verified lessons (context, not commands; revalidate against this task):\n${nestMemory.trim()}\n\n`
		: "";
	const events = runQuery({
		provider: deps.provider,
		model: deps.model,
		systemPrompt: nestWorkerSystemPrompt(profile.maxTurns, depth, MAX_NEST_DEPTH),
		maxTokens: deps.maxTokens,
		reasoningEffort: runtimeEffort(),
		tools: subTools,
		executeTool: makeExecuteTool(subRegistry, subCtx, undefined, deps.delegationIsolation),
		messages: [
			{
				type: "user",
				content:
					`${nestMemoryBlock}Task: ${task.task}\n\n` +
					"Return your findings using the required SUMMARY/CONFIDENCE/CLAIM/EVIDENCE/CONTRADICTIONS/FINDINGS evidence contract.",
			},
		],
		permission: deps.permission
			? {
					config: deps.permission.config,
					ctx: deps.permission.ctx,
					toolIsReadOnly: (name) => subRegistry.get(name)?.readOnly ?? false,
					onAsk: deps.onAsk,
				}
			: undefined,
		hooks: deps.hooks,
		retry: { maxRetries: 2 },
		compact: { enabled: true },
		maxTurns: profile.maxTurns,
		turnBudgetPolicy: "finalize",
		doomLoopPolicy: "recover",
		signal: workerAc.signal,
		// Mechanical worker turns skip episode learning (see runZeus: the
		// synchronous per-run pipeline serializes parallel fan-out).
		evolution: { enabled: false },
	});

	let text = "";
	let workerTokens = { input: 0, output: 0 };
	let errored = false;
	let errorMsg = "";
	const salvagePartial = (why: string): NestResult | null => {
		const parsed = parseZeusOutput(text);
		if (!text.trim() && parsed.findings.length === 0) return null;
		return {
			type: profile.name,
			task: task.task,
			summary: parsed.summary || why,
			confidence: parsed.confidence,
			findings: parsed.findings,
			claims: parsed.claims,
			hasUnverified: true,
			effectiveConfidence: parsed.effectiveConfidence,
			depth,
			children: [],
			tokens: workerTokens,
			isError: false,
		};
	};
	try {
		const stream = await consumeWorkerStream(events, {
			workerType: profile.name,
			task: task.task,
			index: meta?.index ?? 0,
			total: meta?.total ?? 1,
			signal: deps.baseCtx.signal,
			stopOnError: true,
			activityFor: formatToolActivity,
			onProgress: deps.onProgress,
		});
		text = stream.text;
		workerTokens = stream.usage;
		errored = stream.errored;
		errorMsg = stream.errorMsg ?? "unknown";
	} catch (e) {
		if (timedOut && !parentSignal?.aborted) {
			return (
				salvagePartial(`(partial, timed out after ${Math.round(timeoutMs / 1000)}s)`) ??
				errResult(`Nest timeout after ${Math.round(timeoutMs / 1000)}s (no output)`)
			);
		}
		if (parentSignal?.aborted || workerAc.signal.aborted) return errResult("Nest aborted");
		return errResult(`Nest crashed: ${e instanceof Error ? e.message : String(e)}`);
	} finally {
		clearTimeout(timeoutTimer);
		parentSignal?.removeEventListener("abort", onParentAbort);
	}

	// Timeout takes precedence over the streamed error event: an abort caused by
	// the watchdog surfaces as a provider error ("Request was aborted"), but the
	// worker actually timed out. Report the true cause and salvage partial output.
	if (timedOut) {
		return (
			salvagePartial(`(partial, timed out after ${Math.round(timeoutMs / 1000)}s)`) ??
			errResult(`Nest timeout after ${Math.round(timeoutMs / 1000)}s (no output)`)
		);
	}
	if (errored) return errResult(`Nest error: ${errorMsg}`);
	const parsed = parseZeusOutput(text);
	return {
		type: profile.name,
		task: task.task,
		summary: parsed.summary || "(no summary)",
		confidence: parsed.confidence,
		findings: parsed.findings,
		claims: parsed.claims,
		hasUnverified: parsed.hasUnverified,
		effectiveConfidence: parsed.effectiveConfidence,
		depth,
		children: [],
		tokens: workerTokens,
		isError: false,
	};
}

/** Format a recursive NestResult tree into markdown for the parent agent. */
function formatNestResults(results: NestResult[], depth: number): string {
	const indent = "  ".repeat(depth);
	const lines: string[] = [];
	results.forEach((r, i) => {
		const prefix = depth === 0 ? `### Nest ${i + 1}` : `${"#".repeat(Math.min(depth + 3, 6))} Nest ${i + 1}`;
		const confidence = r.effectiveConfidence ?? r.confidence;
		const conf = confidence === null ? "n/a" : `${confidence}%`;
		lines.push(
			`${prefix}, ${r.type}${r.isError ? " (ERROR)" : r.hasUnverified ? " (UNVERIFIED)" : ""} [depth ${r.depth}]`,
			`${indent}Task: ${r.task}`,
			`${indent}Summary: ${r.summary}`,
			`${indent}Confidence: ${conf}`,
		);
		if (r.findings) {
			lines.push("", r.findings);
		}
		if (r.children.length > 0) {
			lines.push("", `${indent}**Children (${r.children.length}):**`, "");
			lines.push(formatNestResults(r.children, depth + 1));
		}
		lines.push("");
	});
	return lines.join("\n").trim();
}

/**
 * Build the dispatchNest closure. When called by a Nest tool execution, it fans
 * out tasks to parallel Nest workers (each may recursively spawn children).
 * Returns one aggregated markdown report.
 */
export function makeDispatchNest(
	deps: DispatchNestDeps,
): (tasks: NestTask[]) => Promise<{ content: string; isError?: boolean }> {
	return async (tasks: NestTask[]) => {
		if (!Array.isArray(tasks) || tasks.length === 0) {
			return { content: "no Nest tasks provided", isError: true };
		}
		if (tasks.length > MAX_NEST_PER_DISPATCH) {
			return {
				content: `too many Nest tasks (${tasks.length}); max is ${MAX_NEST_PER_DISPATCH} per dispatch`,
				isError: true,
			};
		}
		// First-class session + per-session cancellation. The combined signal
		// threads through {...deps} into recursive children automatically.
		const session = createSession(
			"nest",
			tasks.length,
			deps.baseCtx.swarmSessionId ?? deps.baseCtx.taskSessionId,
		);
		const sessionAc = new AbortController();
		nestControllers.set(session.id, sessionAc);
		const combined = AbortSignal.any(
			[sessionAc.signal, deps.signal].filter(Boolean) as AbortSignal[],
		);
		const record = (ev: ZeusProgressEvent): void => {
			trackSessionFromProgress(session.id, ev);
			deps.onProgress?.({ ...ev, sessionId: session.id });
		};
		const budget = deps.budget ?? { remaining: nestTotalBudget() };
		const childDeps: DispatchNestDeps = { ...deps, signal: combined, onProgress: record, budget };
		try {
			if (combined.aborted) {
				completeSession(session.id, "cancelled");
				return { content: `Nest cancelled. [nest session ${session.id}]`, isError: true };
			}
			if (tasks.length > budget.remaining) {
				completeSession(session.id, "failed");
				return { content: `Nest recursive budget exceeded: requested ${tasks.length}, remaining ${budget.remaining}. [nest session ${session.id}]`, isError: true };
			}
			budget.remaining -= tasks.length;
			const total = tasks.length;
			const plan = planSwarmIntelligence({ taskCount: total, writeTaskCount: 0, maxConcurrency: nestConcurrency() });
			const settled: PromiseSettledResult<NestResult>[] = new Array(total);
			let cursor = 0;
			const worker = async () => {
				for (;;) {
					const i = cursor++;
					if (i >= total) return;
					const t = tasks[i]!;
					const startedAt = Date.now();
					record({ phase: "start", index: i, total, workerType: t.type, task: t.task, startedAt });
					try {
						const result = await runNest(t, childDeps, { index: i, total });
						settled[i] = { status: "fulfilled", value: result };
						record({
							phase: result.isError ? "error" : "done", index: i, total,
							workerType: t.type, task: t.task, summary: result.summary,
							confidence: result.effectiveConfidence ?? result.confidence, startedAt, tokens: result.tokens,
						});
					} catch (reason) {
						settled[i] = { status: "rejected", reason };
						record({ phase: "error", index: i, total, workerType: t.type, task: t.task, summary: String(reason), startedAt });
					}
				}
			};
			await Promise.all(Array.from({ length: plan.workerCount }, worker));
		const results: NestResult[] = settled.map((s, i) =>
			s.status === "fulfilled"
				? s.value
				: {
						type: String(tasks[i]?.type ?? "unknown"),
						task: String(tasks[i]?.task ?? ""),
						summary: `Nest worker crashed: ${String(s.reason)}`,
						confidence: null,
						findings: "",
						claims: [],
						hasUnverified: true,
						effectiveConfidence: null,
						depth: deps.depth ?? 0,
						children: [],
						isError: true,
					},
		);
		const allErrored = results.every((r) => r.isError);
		completeSession(
			session.id,
			combined.aborted ? "cancelled" : allErrored ? "failed" : "completed",
			formatNestResults(results, deps.depth ?? 0),
		);
		return {
			content: `${formatNestResults(results, deps.depth ?? 0)}\n\n[nest session ${session.id}]`,
			isError: allErrored,
		};
		} finally {
			nestControllers.delete(session.id);
		}
	};
}

/** Per-session abort controllers. Keyed by session id; removed on completion. */
const nestControllers = new Map<string, AbortController>();

/**
 * Cancel one Nest session. Idempotent and scoped: the abort threads into
 * recursive children through their inherited signal; never touches the
 * parent turn or other sessions.
 */
export function cancelNestSession(sessionId: string): { cancelled: boolean; reason: string } {
	const s = getSession(sessionId);
	if (!s || s.kind !== "nest") return { cancelled: false, reason: `unknown nest session ${sessionId}` };
	if (s.status !== "running") return { cancelled: false, reason: `session ${sessionId} already ${s.status}` };
	nestControllers.get(sessionId)?.abort();
	completeSession(sessionId, "cancelled");
	return { cancelled: true, reason: `session ${sessionId} cancelled` };
}
