// Super-agent Integration: combines Router, Worker, Subscription, Full-Duplex, and Watchdog
// Main entry point for the Two-Level Architecture from DeepSeek Harness paper

import { Router, createRouter, type RouterConfig, type RouterEvent, type RouteDecision } from "./router.ts";
import { Worker, getWorkerConfig, restoreWorker, restoreWorkerState, type WorkerConfig, type SpawnWorkerOptions, type WorkerResult } from "./worker.ts";
import { createSubscriptionManager, type SubscriptionConfig, type SpeculativeResult, type SpeculativeRunner, type RecallQuery, type SubscriptionEvent } from "./subscription.ts";
import { createAsyncAgent, type FullDuplexAgent, type FullDuplexOptions } from "./full-duplex.ts";
import { Watchdog, createWatchdogForRouter, type WatchdogConfig } from "./watchdog.ts";
import type { LLMProvider } from "../provider/provider.ts";
import { runQuery } from "../agent/query.ts";
import type { ToolRegistry } from "../tools/registry.ts";
import type { ToolContext } from "../tools/types.ts";
import type { HookManager } from "../hooks/manager.ts";
import type { PermissionConfig, PermissionContext } from "../permission/types.ts";
import type { ToolCall } from "../types/core.ts";

export interface SuperAgentConfig {
	router?: Partial<RouterConfig>;
	worker?: Partial<WorkerConfig>;
	subscription?: Partial<SubscriptionConfig>;
	watchdog?: Partial<WatchdogConfig>;
}

export interface SuperAgentContext {
	provider: LLMProvider;
	/** Optional model dedicated to task execution. Defaults to the user's selected model. */
	workerModel?: string;
	baseRegistry: ToolRegistry;
	baseCtx: ToolContext;
	permission?: { config: PermissionConfig; ctx: PermissionContext };
	onAsk?: (call: ToolCall) => Promise<"allow" | "deny">;
	hooks?: HookManager;
	cwd: string;
	home?: string;
	routerModel?: string;	// classification model; defaults to provider.model
}

export class SuperAgent {
	private router: Router;
	private subscriptionManager: ReturnType<typeof createSubscriptionManager>;
	private watchdog: ReturnType<typeof createWatchdogForRouter>;
	private context: SuperAgentContext;
	private config: SuperAgentConfig;
	private activeWorkers: Map<string, Worker> = new Map();
	private taskResults: Map<string, WorkerResult> = new Map();
	private workerRuns: Map<string, Promise<WorkerResult>> = new Map();
	private pendingEvents: Map<string, RouterEvent[]> = new Map();
	private workerTokensByTask: Map<string, { input: number; output: number }> = new Map();
	private stopping = false;
	private suppressWorkerFailure = new Set<string>();
	private recoveryPromise: Promise<void> | null = null;
	private watchdogRecoveryRuns = new Set<Promise<boolean>>();
	private fullDuplexAgents: Map<string, FullDuplexAgent> = new Map();
	private recoveryHistory: Array<{ action: string; targetId: string; success: boolean; timestamp: number }> = [];
	private quarantinedTasks: Map<string, { reason: string; timestamp: number }> = new Map();

	private markBackpressure(taskId: string, reason: string): void {
		this.quarantinedTasks.delete(taskId);
		this.quarantinedTasks.set(taskId, { reason, timestamp: Date.now() });
		if (this.quarantinedTasks.size > 64) this.quarantinedTasks.delete(this.quarantinedTasks.keys().next().value!);
	}

	constructor(context: SuperAgentContext, config: SuperAgentConfig = {}) {
		this.context = context;
		this.config = config;

		// Fast-path rules stay local. Ambiguous tasks use a short, tool-less
		// Router classification call; it uses the selected model unless explicitly
		// overridden with NAKATA_ROUTER_MODEL. Malformed output falls back to rules.
		const routerConfig: Partial<RouterConfig> = {
			...config.router,
			model: config.router?.model ?? context.routerModel ?? context.provider.model,
		};
		this.router = createRouter(context.cwd, routerConfig, context.home, async ({ event, context: routingContext, model }) => {
			const stream = runQuery({
				provider: context.provider,
				model,
				systemPrompt: "You are Nakata's task router. Return ONLY JSON with keys action, workerType, reason, estimatedTokens. action must be route, reject, or escalate. workerType must be code, research, conversation, maintenance, or verifier when action=route. Never claim to execute the task. Choose the narrowest specialist. If ambiguous, use conversation.",
				maxTokens: 180,
				tools: [],
				executeTool: async () => ({ content: "Router has no tools", isError: true }),
				messages: [{
					type: "user",
					content: `Task event:\n${JSON.stringify({ taskId: event.taskId, triggerType: event.triggerType, content: event.content.slice(0, 6000) })}\n\nRouting context:\n${routingContext}`,
				}],
				retry: { maxRetries: 1 },
				evolution: { enabled: false },
			});
			let output = "";
			let tokens = 0;
			for await (const item of stream) {
				if (item.type === "text" && item.content) output += item.content;
				if (item.type === "done" && item.usage) tokens = item.usage.input + item.usage.output;
				if (item.type === "error") return null;
			}
			const json = output.match(/\{[\s\S]*\}/)?.[0];
			if (!json) return null;
			try {
				const parsed = JSON.parse(json) as Record<string, unknown>;
				const action = parsed.action;
				const workerTypes = ["code", "research", "conversation", "maintenance", "verifier"];
				if (action !== "route" && action !== "reject" && action !== "escalate") return null;
				if (action === "route" && !workerTypes.includes(String(parsed.workerType))) return null;
				return {
					action,
					...(action === "route" ? { workerType: String(parsed.workerType) } : {}),
					reason: typeof parsed.reason === "string" ? parsed.reason.slice(0, 300) : "Router model classification",
					contextSummary: routingContext.slice(0, 500),
					estimatedTokens: Number.isFinite(tokens) ? tokens : 0,
				};
			} catch {
				return null;
			}
		});

		// Create Subscription Manager for pass-through routing
		this.subscriptionManager = createSubscriptionManager(this.router.getSession().id, config.subscription, context.cwd, context.home);

		// Create Watchdog for external monitoring
		this.watchdog = createWatchdogForRouter(this.router, context.cwd, process.pid, {
			onAlert: (alert) => this.handleWatchdogAlert(alert),
			onRecovery: (action, targetId, success) => this.handleRecovery(action, targetId, success),
			onRecover: (action, target) => {
				const recovery = this.handleWatchdogRecovery(action, target).catch((error) => {
					console.error("[SuperAgent] Watchdog recovery handler failed:", error);
					return false;
				});
				this.watchdogRecoveryRuns.add(recovery);
				void recovery.finally(() => this.watchdogRecoveryRuns.delete(recovery));
				return recovery;
			},
		}, config.watchdog);

		// Register router with watchdog
		this.watchdog.registerTarget({
			id: "router",
			type: "router",
			pid: process.pid,
			cwd: context.cwd,
			lastOutputAt: Date.now(),
			turnCount: 0,
			semanticStallCount: 0,
			busy: false,
		});
	}

	// Main entry point: process an incoming event/trigger
	async processEvent(event: RouterEvent): Promise<RouteDecision> {
		if (this.stopping) {
			return { action: "escalate", reason: "SuperAgent is shutting down; event was not accepted.", contextSummary: "", estimatedTokens: 0 };
		}
		// Ensure monitoring is active even when callers use processEvent directly
		// instead of the explicit start() lifecycle method.
		this.watchdog.start();
		// Router is the single routing authority. SubscriptionManager only records
		// context; it must not independently create a second placeholder route.
		this.watchdog.heartbeat("router");
		await this.ensureRecovery();
		const decision = await this.router.route(event);

		if (decision.action === "pass_through") {
			const active = this.activeWorkers.get(event.taskId);
			if (!active) {
				// The persisted route may outlive its process. Do not pass an event to
				// a missing worker: explicitly re-route it as a fresh execution.
				const rerouted = await this.router.route(event, { allowPassThrough: false });
				if (rerouted.action === "route" && rerouted.workerType) {
					await this.spawnWorkerForTask(event.taskId, event.content, rerouted.workerType, event.triggerType);
				}
				return rerouted;
			}
			const queue = this.pendingEvents.get(event.taskId) ?? [];
			if (event.eventId && queue.some((item) => item.eventId === event.eventId)) {
				return { ...decision, reason: "Duplicate follow-up already queued" };
			}
			if (queue.length >= 100) {
				const reason = "Worker follow-up queue reached its safety limit; manual review is required.";
				this.markBackpressure(event.taskId, reason);
				return { action: "escalate", reason, contextSummary: decision.contextSummary, estimatedTokens: 0 };
			}
			const recorded = this.subscriptionManager.recordQueuedEvent(event);
			if (!recorded) {
				const reason = "Subscription delivery backpressure refused event; manual review is required.";
				this.markBackpressure(event.taskId, reason);
				return { action: "escalate", reason, contextSummary: decision.contextSummary, estimatedTokens: 0 };
			}
			queue.push({ ...event, eventId: recorded?.eventId ?? event.eventId ?? `evt-${crypto.randomUUID()}` });
			this.pendingEvents.set(event.taskId, queue);
			const speculative = this.subscriptionManager.getSpeculativeResult(event.taskId, event.triggerType, event.content);
			if (speculative) {
				decision.speculativeHit = true;
				decision.speculativeResult = speculative;
				decision.reason = `Speculative cache hit for ${event.taskId}`;
			}
			return decision;
		}

		if (decision.action === "route" && decision.workerType) {
			if (!this.subscriptionManager.canSubscribe(event.taskId)) {
				this.router.failSubscription(event.taskId);
				return { action: "escalate", reason: "The active worker subscription limit has been reached.", contextSummary: decision.contextSummary, estimatedTokens: 0 };
			}
			await this.spawnWorkerForTask(event.taskId, event.content, decision.workerType, event.triggerType);
		}
		return decision;
	}

	// Spawn a worker for a specific task
	private async spawnWorkerForTask(
		taskId: string,
		task: string,
		workerType: string,
		triggerType: string,
		consumedEventIds: string[] = [],
	): Promise<WorkerResult> {
		const workerConfig = { ...getWorkerConfig(workerType), ...(this.config.worker ?? {}), model: this.config.worker?.model ?? this.context.workerModel ?? this.context.provider.model, workerType };

		const options: SpawnWorkerOptions = {
			taskId,
			task,
			workerType,
			cwd: this.context.cwd,
			home: this.context.home,
			consumedEventIds,
			provider: this.context.provider,
			baseRegistry: this.context.baseRegistry,
			baseCtx: this.context.baseCtx,
			permission: this.context.permission,
			onAsk: this.context.onAsk,
			hooks: this.context.hooks,
			onProgress: (ev) => this.handleWorkerProgress(ev),
		};

		const worker = new Worker(options, workerConfig);
		this.launchWorker(taskId, worker, triggerType);

		return { summary: "Worker spawned", confidence: 0, findings: "", isError: false };
	}

	private launchWorker(taskId: string, worker: Worker, triggerType: string): void {
		try {
			if (!this.subscriptionManager.getSubscription(taskId)) {
				this.subscriptionManager.subscribe(taskId, worker.getSessionId(), triggerType);
			} else {
				this.subscriptionManager.bindWorkerSession(taskId, worker.getSessionId());
			}
			this.router.bindWorkerSession(taskId, worker.getSessionId());
		} catch (error) {
			worker.abort();
			this.subscriptionManager.fail(taskId, "Could not persist Worker subscription before launch.");
			this.router.failSubscription(taskId);
			throw error;
		}

		this.activeWorkers.set(taskId, worker);
		this.quarantinedTasks.delete(taskId);
		// The Worker already persisted the consumed IDs on construction.
		this.subscriptionManager.acknowledgeQueuedEvents(taskId, worker.getState().consumedEventIds);
		this.watchdog.registerTarget({
			id: `worker-${taskId}`,
			type: "worker",
			pid: process.pid,
			sessionId: worker.getSessionId(),
			cwd: this.context.cwd,
			lastOutputAt: Date.now(),
			turnCount: 0,
			semanticStallCount: 0,
			busy: true,
		});
		const run = worker.execute();
		this.workerRuns.set(taskId, run);
		void run.then((result) => {
			if (this.activeWorkers.get(taskId) !== worker) return;
			if (result.isError || worker.getState().status === "cancelled") this.handleWorkerError(taskId, new Error(result.summary || "Worker cancelled"));
			else return this.handleWorkerComplete(taskId, result);
		}).catch((error) => {
			if (this.activeWorkers.get(taskId) !== worker) return;
			this.handleWorkerError(taskId, error instanceof Error ? error : new Error(String(error)));
		}).finally(() => {
			if (this.workerRuns.get(taskId) === run) this.workerRuns.delete(taskId);
		});
	}

	private ensureRecovery(): Promise<void> {
		if (!this.recoveryPromise) {
			this.recoveryPromise = this.recoverActiveWorkers().catch((error) => {
				console.error("[SuperAgent] Worker recovery failed:", error);
			});
		}
		return this.recoveryPromise;
	}

	private async recoverActiveWorkers(): Promise<void> {
		const subscriptions = [...this.router.getState().activeSubscriptions.values()];
		for (const subscription of subscriptions) {
			if (this.stopping) return;
			if (this.activeWorkers.has(subscription.taskId)) continue;
			let saved;
			try {
				saved = restoreWorkerState(subscription.workerSessionId, this.context.cwd, this.context.home);
			} catch {
				saved = null;
			}
			if (!saved || saved.taskId !== subscription.taskId) {
				this.router.failSubscription(subscription.taskId);
				this.subscriptionManager.fail(subscription.taskId, "No valid durable Worker checkpoint was found during recovery.");
				continue;
			}
			if (saved.status === "completed" && saved.result && !saved.result.isError) {
				this.taskResults.set(subscription.taskId, saved.result);
				this.router.completeSubscription(subscription.taskId, saved.tokensUsed.input + saved.tokensUsed.output);
				this.subscriptionManager.complete(subscription.taskId, saved.tokensUsed.input + saved.tokensUsed.output);
				continue;
			}
			if (saved.status === "failed" || saved.status === "cancelled") {
				if (saved.result) this.taskResults.set(subscription.taskId, saved.result);
				this.router.failSubscription(subscription.taskId);
				this.subscriptionManager.fail(subscription.taskId, `Recovered Worker was ${saved.status}.`);
				continue;
			}
			const queued = await this.subscriptionManager.getQueuedEvents(subscription.taskId);
			const consumed = new Set(saved.consumedEventIds ?? []);
			const unconsumed = queued.filter((event) => !consumed.has(event.eventId));
			if (unconsumed.length > 0) this.pendingEvents.set(subscription.taskId, unconsumed.map((event) => ({
				taskId: event.taskId, eventId: event.eventId, triggerType: event.triggerType, content: event.content, metadata: event.metadata,
			})));
			const worker = restoreWorker({
				taskId: subscription.taskId,
				workerType: saved.workerType,
				cwd: this.context.cwd,
				home: this.context.home,
				provider: this.context.provider,
				baseRegistry: this.context.baseRegistry,
				baseCtx: this.context.baseCtx,
				permission: this.context.permission,
				hooks: this.context.hooks,
			}, subscription.workerSessionId);
			if (!worker) {
				this.router.failSubscription(subscription.taskId);
				this.subscriptionManager.fail(subscription.taskId, "Worker checkpoint could not be reconstructed.");
				continue;
			}
			if (this.stopping) {
				worker.abort();
				continue;
			}
			this.launchWorker(subscription.taskId, worker, subscription.triggerType);
		}
	}

	private handleWorkerProgress(event: { phase: string; workerType: string; taskId: string; summary?: string; tokens?: { input: number; output: number }; error?: string }): void {
		// Update watchdog
		this.watchdog.heartbeat(`worker-${event.taskId}`);

		// Update subscription
		this.subscriptionManager.updateSubscription(event.taskId);
	}

	private async handleWorkerComplete(taskId: string, result: WorkerResult): Promise<void> {
		if (this.stopping) {
			this.taskResults.set(taskId, result);
			this.pendingEvents.delete(taskId);
			this.subscriptionManager.fail(taskId, "SuperAgent stopped before follow-up processing completed.");
			this.router.failSubscription(taskId);
			this.workerTokensByTask.delete(taskId);
			this.activeWorkers.delete(taskId);
			this.watchdog.unregisterTarget(`worker-${taskId}`);
			return;
		}
		this.taskResults.set(taskId, result);
		const tokens = this.activeWorkers.get(taskId)?.getTokensUsed() ?? { input: 0, output: 0 };
		const total = this.workerTokensByTask.get(taskId) ?? { input: 0, output: 0 };
		total.input += tokens.input;
		total.output += tokens.output;
		this.workerTokensByTask.set(taskId, total);
		this.watchdog.unregisterTarget(`worker-${taskId}`);
		this.activeWorkers.delete(taskId);

		const queued = this.pendingEvents.get(taskId) ?? [];
		if (queued.length > 0) {
			this.pendingEvents.delete(taskId);
			this.quarantinedTasks.delete(taskId);
			const recalled = await this.subscriptionManager.recallContext(taskId, 30);
			const priorContext = result.findings ? result.findings.slice(0, 4000) : result.summary;
			const chainContext = recalled.map((event) => `[${event.triggerType}] ${event.content}`).join("\n").slice(-6000);
			const followUp = [
				`Previous worker findings:\n${priorContext}`,
				chainContext ? `Recent queued context:\n${chainContext}` : "",
				queued.map((event, index) => `Follow-up ${index + 1} (${event.triggerType}):\n${event.content}`).join("\n\n"),
			].filter(Boolean).join("\n\n---\n\n");
			const workerType = this.router.getState().activeSubscriptions.get(taskId)?.workerType ?? "conversation";
			const triggerType = queued[queued.length - 1]?.triggerType ?? "manual";
			await this.spawnWorkerForTask(taskId, followUp, workerType, triggerType, queued.map((event) => event.eventId).filter((id): id is string => Boolean(id)));
			return;
		}

		this.quarantinedTasks.delete(taskId);
		this.subscriptionManager.complete(taskId, total.input + total.output);
		this.router.completeSubscription(taskId, total.input + total.output);
		this.workerTokensByTask.delete(taskId);
	}

	private handleWorkerError(taskId: string, error: Error): void {
		if (this.suppressWorkerFailure.delete(taskId)) {
			this.watchdog.unregisterTarget(`worker-${taskId}`);
			this.activeWorkers.delete(taskId);
			return;
		}
		this.taskResults.set(taskId, { summary: error.message, confidence: 0, findings: "", isError: true });
		this.quarantinedTasks.delete(taskId);
		this.subscriptionManager.fail(taskId, error.message);
		this.router.failSubscription(taskId);
		this.pendingEvents.delete(taskId);
		this.workerTokensByTask.delete(taskId);
		this.watchdog.unregisterTarget(`worker-${taskId}`);
		this.activeWorkers.delete(taskId);
	}

	/** Wait until all routed worker batches have settled (useful for one-shot CLI calls). */
	async waitForIdle(timeoutMs = 300_000): Promise<void> {
		const deadline = Date.now() + Math.max(1, timeoutMs);
		while (this.workerRuns.size > 0 || this.watchdogRecoveryRuns.size > 0) {
			const remaining = deadline - Date.now();
			if (remaining <= 0) throw new Error(`Workers and recovery actions did not become idle within ${timeoutMs}ms`);
			const pending: Promise<unknown>[] = [...this.workerRuns.values(), ...this.watchdogRecoveryRuns];
			const settled = await Promise.race([
				Promise.allSettled(pending).then(() => true),
				Bun.sleep(remaining).then(() => false),
			]);
			if (!settled) throw new Error(`Workers and recovery actions did not become idle within ${timeoutMs}ms`);
		}
	}

	private async handleWatchdogRecovery(action: import("./watchdog.ts").RecoveryAction, target: import("./watchdog.ts").MonitoredTarget): Promise<boolean> {
		if (this.stopping) return false;
		if (action.type !== "restart_worker" || target.type !== "worker" || !target.id.startsWith("worker-")) return false;
		const taskId = target.id.slice("worker-".length);
		const subscription = this.router.getState().activeSubscriptions.get(taskId);
		if (!subscription) return false;

		const active = this.activeWorkers.get(taskId);
		if (active) {
			const currentStatus = active.getState().status;
			if (currentStatus === "completed" || currentStatus === "failed" || currentStatus === "cancelled") return false;
			const running = this.workerRuns.get(taskId);
			this.suppressWorkerFailure.add(taskId);
			active.abort();
			if (running) {
				const settled = await Promise.race([
					running.then(() => true, () => true),
					Bun.sleep(5000).then(() => false),
				]);
				if (!settled) {
					this.suppressWorkerFailure.delete(taskId);
					return false; // Never start a duplicate while the old worker may still write.
				}
			}
			await Promise.resolve();
			this.suppressWorkerFailure.delete(taskId);
			try { active.markForRecovery(); } catch { return false; }
		}

		const saved = restoreWorkerState(subscription.workerSessionId, this.context.cwd, this.context.home);
		if (!saved || saved.status !== "pending") return false;
		const worker = restoreWorker({
			taskId,
			workerType: saved.workerType,
			cwd: this.context.cwd,
			home: this.context.home,
			provider: this.context.provider,
			baseRegistry: this.context.baseRegistry,
			baseCtx: this.context.baseCtx,
			permission: this.context.permission,
			onAsk: this.context.onAsk,
			hooks: this.context.hooks,
		}, subscription.workerSessionId);
		if (!worker) return false;
		this.launchWorker(taskId, worker, subscription.triggerType);
		return true;
	}

	private handleWatchdogAlert(alert: { level: string; message: string; checks: any }): void {
		console.log(`[SuperAgent] Watchdog ${alert.level}: ${alert.message}`);
		// Could trigger router to re-route or take corrective action
	}

	private handleRecovery(action: string, targetId: string, success: boolean): void {
		this.recoveryHistory.push({ action, targetId, success, timestamp: Date.now() });
		if (this.recoveryHistory.length > 64) this.recoveryHistory.shift();
		console.log(`[SuperAgent] Recovery ${action} for ${targetId}: ${success ? "succeeded" : "failed"}`);
	}

	// Start all background monitoring
	start(): void {
		this.stopping = false;
		this.watchdog.start();
		void this.ensureRecovery();
	}

	// Stop everything gracefully
	async stop(): Promise<void> {
		this.stopping = true;
		this.watchdog.stop();
		if (this.recoveryPromise) await this.recoveryPromise;

		// Stop all active workers
		for (const worker of this.activeWorkers.values()) worker.abort();
		let idleError: Error | undefined;
		try { await this.waitForIdle(10_000); }
		catch (error) { idleError = error instanceof Error ? error : new Error(String(error)); }

		// Stop only this SuperAgent's background agents; a process-global manager
		// would let one user's shutdown cancel another session's tasks.
		await Promise.allSettled([...this.fullDuplexAgents.values()].map((agent) => agent.stop()));
		this.fullDuplexAgents.clear();

		this.router.stop();
		if (idleError) throw idleError;
	}

	/** Return the latest completed result for a task in this agent lifetime. */
	getTaskResult(taskId: string): WorkerResult | null {
		return this.taskResults.get(taskId) ?? null;
	}

	/** Resolved model roles. No model-size inference or automatic downgrade occurs. */
	getModelAssignments(): { routing: string; execution: string } {
		return {
			routing: this.config.router?.model ?? this.context.routerModel ?? this.context.provider.model,
			execution: this.config.worker?.model ?? this.context.workerModel ?? this.context.provider.model,
		};
	}

	/** Deterministic, read-only, cross-component coordination health snapshot. */
	getOrchestrationHealthReport(observedAt: number = Date.now()) {
		const now = Number.isFinite(observedAt) ? observedAt : Date.now();
		const router = this.router.getState();
		const watchdog = this.watchdog.getState();
		const delivery = this.subscriptionManager.getDeliveryHealthSnapshot(now);
		const subscriptions = new Map(delivery.subscriptions.map((sub) => [sub.taskId, sub]));
		const thresholdMs = this.config.watchdog?.outputCheckWindowMs ?? 300_000;
		const maxQueue = this.config.subscription?.maxPendingEventsPerSubscription ?? 100;
		const workers = [...this.activeWorkers.entries()]
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([taskId, worker]) => {
				const health = worker.getWorkerHealthSnapshot(now);
				const subscription = subscriptions.get(taskId);
				const watchdogTarget = this.watchdog.getTarget(`worker-${taskId}`);
				const outputAgeMs = watchdogTarget ? Math.max(0, now - watchdogTarget.lastOutputAt) : null;
				const queuedEvents = this.pendingEvents.get(taskId)?.length ?? 0;
				const stalled = health.inflightCount > 0 && (
					(health.sinceLastProgressMs ?? 0) >= thresholdMs ||
					(outputAgeMs !== null && outputAgeMs >= thresholdMs) ||
					(watchdogTarget?.semanticStallCount ?? 0) >= (this.config.watchdog?.semanticStallThreshold ?? 3)
				);
				const backpressured = queuedEvents >= 100 ||
					(subscription?.pendingEvents ?? 0) >= maxQueue ||
					this.quarantinedTasks.has(taskId);
				return {
					...health, taskId, queuedEvents,
					durablePendingEvents: subscription?.pendingEvents ?? 0,
					subscriberSessionId: subscription?.workerSessionId ?? null,
					watchdogOutputAgeMs: outputAgeMs, stalled, backpressured,
				};
			});
		const orphanedTaskIds = [...router.activeSubscriptions.keys()]
			.filter((taskId) => !this.activeWorkers.has(taskId))
			.sort();
		const missingSubscriptionTaskIds = [...this.activeWorkers.keys()]
			.filter((taskId) => !subscriptions.has(taskId)).sort();
		const stalledTaskIds = workers.filter((item) => item.stalled).map((item) => item.taskId);
		const backpressuredTaskIds = [...new Set([
			...workers.filter((item) => item.backpressured).map((item) => item.taskId),
			...this.quarantinedTasks.keys(),
		])].sort();
		return {
			observedAt: now,
			healthy: !this.stopping && watchdog.healthy && stalledTaskIds.length === 0 &&
				backpressuredTaskIds.length === 0 && missingSubscriptionTaskIds.length === 0 &&
				orphanedTaskIds.length === 0,
			router: {
				totalRoutes: router.routingStats.totalRoutes,
				activeSubscriptions: router.activeSubscriptions.size,
				orphanedTaskIds, missingSubscriptionTaskIds,
				quarantinedTaskIds: [...this.quarantinedTasks.keys()].sort(),
			},
			watchdog: {
				healthy: watchdog.healthy,
				consecutiveUnhealthy: watchdog.consecutiveUnhealthy,
				lastCheckAt: watchdog.lastCheckAt,
				alertCount: watchdog.alerts.length,
				recoveryHistory: this.recoveryHistory.map((item) => ({ ...item })),
			},
			subscriptions: delivery,
			workers,
			inflightCount: workers.reduce((total, worker) => total + worker.inflightCount, 0),
			queuedEventCount: workers.reduce((total, worker) => total + worker.queuedEvents, 0),
			stalledTaskIds,
			backpressuredTaskIds,
		};
	}

	// Get current state of all components
	getState(): {
		router: ReturnType<Router["getState"]>;
		subscriptions: ReturnType<typeof createSubscriptionManager> extends { getAllSubscriptions: () => infer T } ? T : never;
		watchdog: ReturnType<Watchdog["getState"]>;
		activeWorkers: number;
	} {
		return {
			router: this.router.getState(),
			subscriptions: this.subscriptionManager.getAllSubscriptions(),
			watchdog: this.watchdog.getState(),
			activeWorkers: this.activeWorkers.size,
		};
	}

	/** Speculatively pre-fetch likely next events and cache results. */
	async speculativePrefetch(
		taskId: string,
		predictedEvents: RouterEvent[],
		runner?: SpeculativeRunner,
	): Promise<SpeculativeResult[]> {
		return this.subscriptionManager.speculativeExecute(taskId, predictedEvents, runner);
	}

	/** Query historical task context across spilled sessions and active buffer (Chain of Recall). */
	async searchContextHistory(
		taskId: string,
		filter: RecallQuery,
	): Promise<SubscriptionEvent[]> {
		return this.subscriptionManager.searchRecallContext(taskId, filter);
	}

	// Create a full-duplex async agent for background tasks
	createAsyncAgent(options: FullDuplexOptions): FullDuplexAgent {
		const agent = createAsyncAgent(options);
		this.fullDuplexAgents.set(options.taskId ?? `agent-${crypto.randomUUID()}`, agent);
		return agent;
	}

	// Factory
	static create(context: SuperAgentContext, config?: SuperAgentConfig): SuperAgent {
		return new SuperAgent(context, config);
	}
}