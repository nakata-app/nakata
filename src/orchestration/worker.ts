// Super-agent Worker: isolated context, execution model, single task execution
// Part of the Two-Level Architecture (Router + Worker) from DeepSeek Harness paper.
// Integrates with existing Fleet/Zeus dispatch system.

import { runZeus } from "../director/zeus.ts";
import { ZEUS_PROFILES, type ZeusProfileName } from "../director/profiles.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { ToolRegistry } from "../tools/registry.ts";
import type { ToolContext } from "../tools/types.ts";
import type { HookManager } from "../hooks/manager.ts";
import type { PermissionConfig, PermissionContext } from "../permission/types.ts";
import { createSession, readSession, appendMessage, listSessions, resolveSessionPath } from "../session/store.ts";
import type { SessionHandle } from "../session/types.ts";
import { runtimeHome } from "../profile/runtime.ts";
import type { ConversationMessage, ToolCall } from "../types/core.ts";

export interface WorkerConfig {
	model: string;                    // execution model for actual work
	maxTokens: number;
	workerType: string;               // "code" | "research" | "conversation" | "maintenance" | "verifier"
	profile?: string;                 // Zeus profile name
}

export const DEFAULT_WORKER_CONFIG: WorkerConfig = {
	model: "deepseek-v4.1",           // heavy model
	maxTokens: 8192,
	workerType: "code",
};

export interface WorkerState {
	sessionId: string;
	taskId: string;
	workerType: string;
	cwd: string;
	createdAt: number;
	startedAt: number;
	completedAt: number | null;
	status: "pending" | "running" | "completed" | "failed" | "cancelled";
	task: string;
	config: WorkerConfig;
	consumedEventIds: string[];
	result: WorkerResult | null;
	tokensUsed: { input: number; output: number };
}

/** Snapshot is computed from monotonic state transitions; no task text or secrets are exposed. */
export interface WorkerHealthSnapshot {
	taskId: string;
	sessionId: string;
	status: WorkerState["status"];
	inflightCount: number;
	inflightAgeMs: number;
	queueDepth: number;
	lastProgressAt: number | null;
	sinceLastProgressMs: number | null;
	draining: boolean;
	observedAt: number;
}

export interface WorkerResult {
	summary: string;
	confidence: number;
	findings: string;
	isError: boolean;
	evidence?: any;
	verification?: any;
}

export interface SpawnWorkerOptions {
	taskId: string;
	task: string;
	workerType: string;
	cwd: string;
	provider: LLMProvider;
	baseRegistry: ToolRegistry;
	baseCtx: ToolContext;
	permission?: { config: PermissionConfig; ctx: PermissionContext };
	onAsk?: (call: ToolCall) => Promise<"allow" | "deny">;
	hooks?: HookManager;
	signal?: AbortSignal;
	home?: string;
	resumeSessionId?: string;
	consumedEventIds?: string[];
	onProgress?: (ev: WorkerProgressEvent) => void;
}

export interface WorkerProgressEvent {
	phase: "start" | "progress" | "done" | "error";
	workerType: string;
	taskId: string;
	summary?: string;
	confidence?: number;
	tokens?: { input: number; output: number };
	error?: string;
}

export class Worker {
	private state: WorkerState;
	private config: WorkerConfig;
	private abortController: AbortController;
	private options: SpawnWorkerOptions;
	private session: SessionHandle;
	private execution?: Promise<WorkerResult>;
	private lastProgressAt: number | null = null;
	private draining = false;

	constructor(options: SpawnWorkerOptions, config: Partial<WorkerConfig> = {}, restored?: WorkerState) {
		this.config = { ...DEFAULT_WORKER_CONFIG, ...config };
		this.options = options;
		this.abortController = new AbortController();
		const home = options.home ?? runtimeHome();
		if (options.resumeSessionId) {
			const existing = listSessions(options.cwd, home, { limit: 1000 }).find((entry) => entry.id === options.resumeSessionId);
			this.session = existing
				? { id: options.resumeSessionId, path: existing.path }
				: { id: options.resumeSessionId, path: resolveSessionPath(options.cwd, options.resumeSessionId, home) };
		} else {
			this.session = createSession(options.cwd, home);
		}
		this.state = restored ? {
			...restored,
			sessionId: this.session.id,
			cwd: options.cwd,
			status: restored.status === "running" ? "pending" : restored.status,
			startedAt: 0,
			completedAt: null,
			result: null,
		} : {
			sessionId: this.session.id,
			taskId: options.taskId,
			workerType: this.config.workerType,
			cwd: options.cwd,
			createdAt: Date.now(),
			startedAt: 0,
			completedAt: null,
			status: "pending",
			task: options.task,
			config: this.config,
			consumedEventIds: [...(options.consumedEventIds ?? [])],
			result: null,
			tokensUsed: { input: 0, output: 0 },
		};
		this.lastProgressAt = this.state.status === "running"
			? this.state.startedAt : this.state.completedAt;
		this.persistState();
	}

	execute(): Promise<WorkerResult> {
		if (this.draining && !this.execution) return Promise.reject(new Error("Worker is draining"));
		if (this.execution) return this.execution;
		this.execution = this.executeOnce();
		return this.execution;
	}

	private async executeOnce(): Promise<WorkerResult> {
		this.state.status = "running";
		this.state.startedAt = Date.now();
		this.lastProgressAt = this.state.startedAt;
		this.persistState();

		this.options.onProgress?.({
			phase: "start",
			workerType: this.config.workerType,
			taskId: this.state.taskId,
		});

		try {
			const requestedProfile = this.config.profile;
			const profile = requestedProfile && requestedProfile in ZEUS_PROFILES
				? requestedProfile as ZeusProfileName
				: "scout";
			const result = await runZeus({ type: profile, task: this.state.task }, {
				provider: this.options.provider,
				model: this.config.model,
				workerModel: this.config.model,
				maxTokens: this.config.maxTokens,
				baseRegistry: this.options.baseRegistry,
				baseCtx: this.options.baseCtx,
				permission: this.options.permission,
				onAsk: this.options.onAsk,
				hooks: this.options.hooks,
				signal: AbortSignal.any([
					this.abortController.signal,
					this.options.signal,
					this.options.baseCtx.signal,
				].filter(Boolean) as AbortSignal[]),
				onProgress: (event) => {
					this.lastProgressAt = Date.now();
					this.options.onProgress?.({
					phase: event.phase === "running" ? "progress" : event.phase,
					workerType: event.workerType,
					taskId: this.state.taskId,
					summary: event.summary,
					confidence: event.confidence ?? undefined,
					tokens: event.tokens,
					});
				},
			});

			this.state.completedAt = Date.now();
			this.lastProgressAt = this.state.completedAt;
			this.state.tokensUsed = result.tokens ?? { input: 0, output: 0 };
			this.state.result = {
				summary: result.summary.slice(0, 500),
				confidence: result.effectiveConfidence ?? result.confidence ?? 0,
				findings: result.findings,
				isError: result.isError,
				evidence: result.claims,
				verification: result.verification,
			};
			const wasCancelled = this.abortController.signal.aborted || this.options.signal?.aborted || this.options.baseCtx.signal?.aborted;
			this.state.status = wasCancelled ? "cancelled" : result.isError ? "failed" : "completed";

			this.persistState();

			this.options.onProgress?.({
				phase: this.state.status === "completed" ? "done" : "error",
				workerType: this.config.workerType,
				taskId: this.state.taskId,
				summary: this.state.result.summary,
				confidence: this.state.result.confidence,
				tokens: this.state.tokensUsed,
				error: this.state.status === "failed" ? this.state.result.summary : undefined,
			});

			return this.state.result;
		} catch (error) {
			this.state.completedAt = Date.now();
			this.lastProgressAt = this.state.completedAt;
			this.state.status = (this.abortController.signal.aborted || this.options.signal?.aborted || this.options.baseCtx.signal?.aborted) ? "cancelled" : "failed";
			this.state.result = {
				summary: `Worker error: ${error instanceof Error ? error.message : String(error)}`,
				confidence: 0,
				findings: "",
				isError: true,
			};

			this.persistState();

			this.options.onProgress?.({
				phase: "error",
				workerType: this.config.workerType,
				taskId: this.state.taskId,
				error: this.state.result.summary,
			});

			throw error;
		}
	}

	abort(): void {
		this.abortController.abort();
		if (this.state.status === "pending") {
			this.state.status = "cancelled";
			this.state.completedAt = Date.now();
			this.lastProgressAt = this.state.completedAt;
			this.persistState();
		}
	}

	markForRecovery(): void {
		if (this.state.status !== "cancelled") throw new Error("Only a cancelled Worker can be requeued for recovery");
		this.state.status = "pending";
		this.state.startedAt = 0;
		this.state.completedAt = null;
		this.state.result = null;
		this.lastProgressAt = null;
		this.draining = false;
		this.persistState();
	}

	/** A Worker has one execution slot and no hidden per-worker queue. */
	getWorkerHealthSnapshot(observedAt: number = Date.now()): WorkerHealthSnapshot {
		const now = Number.isFinite(observedAt) ? observedAt : Date.now();
		const running = this.state.status === "running";
		return {
			taskId: this.state.taskId,
			sessionId: this.state.sessionId,
			status: this.state.status,
			inflightCount: running ? 1 : 0,
			inflightAgeMs: running ? Math.max(0, now - this.state.startedAt) : 0,
			queueDepth: 0,
			lastProgressAt: this.lastProgressAt,
			sinceLastProgressMs: this.lastProgressAt === null ? null : Math.max(0, now - this.lastProgressAt),
			draining: this.draining,
			observedAt: now,
		};
	}

	/** Bounded graceful drain: pending work is cancelled; running work is awaited,
	 * but a stalled provider never blocks the caller indefinitely. */
	async drainPendingTasks(timeoutMs: number = 30_000): Promise<boolean> {
		this.draining = true;
		if (this.state.status === "pending") {
			this.abort();
			return true;
		}
		if (this.state.status !== "running" || !this.execution) return true;
		const duration = Number.isFinite(timeoutMs) ? Math.max(0, timeoutMs) : 0;
		if (duration === 0) return false;
		let timeout: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				this.execution.then(() => true, () => true),
				new Promise<boolean>((resolve) => {
					timeout = setTimeout(() => resolve(false), duration);
				}),
			]);
		} finally {
			if (timeout) clearTimeout(timeout);
		}
	}

	private persistState(): void {
		const stateMsg: ConversationMessage = {
			type: "system",
			content: `WORKER_STATE:${JSON.stringify(this.state)}`,
		};
		appendMessage(this.session, stateMsg);
	}

	getState(): WorkerState {
		return {
			...this.state,
			config: { ...this.state.config },
			result: this.state.result ? { ...this.state.result } : null,
			tokensUsed: { ...this.state.tokensUsed },
			consumedEventIds: [...this.state.consumedEventIds],
		};
	}

	getSessionId(): string {
		return this.state.sessionId;
	}

	getTokensUsed(): { input: number; output: number } {
		return this.state.tokensUsed;
	}
}

// Factory for spawning workers
export async function spawnWorker(
	options: SpawnWorkerOptions,
	config?: Partial<WorkerConfig>,
): Promise<WorkerResult> {
	const worker = new Worker(options, config);
	return worker.execute();
}

// Restore worker state from session (for recovery)
export function restoreWorkerState(
	sessionId: string,
	cwd: string,
	home: string = runtimeHome(),
): WorkerState | null {
	const messages = readSession(sessionId, cwd, home);
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.type === "system" && msg.content.startsWith("WORKER_STATE:")) {
			try {
				const parsed = JSON.parse(msg.content.slice("WORKER_STATE:".length));
				const status = parsed.status === "running" ? "pending" : parsed.status;
				if (!["pending", "completed", "failed", "cancelled"].includes(status)) continue;
				if (typeof parsed.task !== "string" || typeof parsed.taskId !== "string") continue;
				const workerType = typeof parsed.workerType === "string" && parsed.workerType.length <= 64 ? parsed.workerType : "";
				if (!workerType || typeof parsed.createdAt !== "number" || !Number.isFinite(parsed.createdAt)) continue;
				const rawConfig = parsed.config && typeof parsed.config === "object" ? parsed.config as Record<string, unknown> : {};
				const rawProfile = typeof rawConfig.profile === "string" && rawConfig.profile in ZEUS_PROFILES ? rawConfig.profile : DEFAULT_WORKER_CONFIG.profile;
				const rawModel = typeof rawConfig.model === "string" && rawConfig.model.length > 0 && rawConfig.model.length <= 200 ? rawConfig.model : DEFAULT_WORKER_CONFIG.model;
				const rawMaxTokens = Number.isSafeInteger(rawConfig.maxTokens) && Number(rawConfig.maxTokens) > 0 && Number(rawConfig.maxTokens) <= 65536 ? Number(rawConfig.maxTokens) : DEFAULT_WORKER_CONFIG.maxTokens;
				const config: WorkerConfig = { ...DEFAULT_WORKER_CONFIG, profile: rawProfile, model: rawModel, maxTokens: rawMaxTokens, workerType };
				const tokensUsed = parsed.tokensUsed && typeof parsed.tokensUsed === "object"
					? { input: Number.isFinite(parsed.tokensUsed.input) && parsed.tokensUsed.input >= 0 ? parsed.tokensUsed.input : 0, output: Number.isFinite(parsed.tokensUsed.output) && parsed.tokensUsed.output >= 0 ? parsed.tokensUsed.output : 0 }
					: { input: 0, output: 0 };
				const consumedEventIds = Array.isArray(parsed.consumedEventIds)
					? parsed.consumedEventIds.filter((id: unknown) => typeof id === "string" && id.length <= 128).slice(-10000)
					: [];
				const result = parsed.result && typeof parsed.result === "object" && typeof parsed.result.summary === "string" && typeof parsed.result.isError === "boolean"
					? parsed.result as WorkerResult
					: null;
				return {
					sessionId,
					taskId: parsed.taskId,
					workerType,
					cwd,
					createdAt: parsed.createdAt,
					startedAt: status === "pending" ? 0 : parsed.startedAt ?? 0,
					completedAt: status === "pending" ? null : parsed.completedAt ?? null,
					status,
					task: parsed.task,
					config,
					consumedEventIds,
					result: status === "pending" ? null : result,
					tokensUsed,
				};
			} catch {
				continue;
			}
		}
	}
	return null;
}

/** Reconstruct an interrupted worker from its durable state record. */
export function restoreWorker(
	options: Omit<SpawnWorkerOptions, "task" | "taskId" | "resumeSessionId"> & { taskId?: string },
	sessionId: string,
): Worker | null {
	const home = options.home ?? runtimeHome();
	const state = restoreWorkerState(sessionId, options.cwd, home);
	if (!state || state.status !== "pending") return null;
	return new Worker({ ...options, task: state.task, taskId: state.taskId, resumeSessionId: sessionId }, state.config, state);
}

// Worker type registry - maps worker types to configurations
export const WORKER_TYPE_CONFIGS: Record<string, Partial<WorkerConfig>> = {
	code: {
		workerType: "code",
		profile: "scout",
	},
	research: {
		workerType: "research",
		profile: "searcher",
	},
	conversation: {
		workerType: "conversation",
		profile: "scout",
	},
	maintenance: {
		workerType: "maintenance",
		profile: "reader",
	},
	verifier: {
		workerType: "verifier",
		profile: "verifier",
	},
};

export function getWorkerConfig(workerType: string): Partial<WorkerConfig> {
	return WORKER_TYPE_CONFIGS[workerType] ?? WORKER_TYPE_CONFIGS.code;
}