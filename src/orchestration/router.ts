// Super-agent Router: long-lived session for task classification and shared routing memory
// Part of the Two-Level Architecture (Router + Worker) from DeepSeek Harness paper.

import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionHandle } from "../session/types.ts";
import { createSession, getSessionEntry, isValidSessionId, listSessions, projectDir, readSession, appendMessage } from "../session/store.ts";
import { runtimeHome } from "../profile/runtime.ts";
import type { ConversationMessage } from "../types/core.ts";
import { redactSecrets } from "../agent/secret-guard.ts";

const ROUTER_POINTER_FILE = ".router-session";

function readRouterPointer(cwd: string, home: string): string | undefined {
	const pointerPath = join(projectDir(cwd, home), ROUTER_POINTER_FILE);
	try {
		const st = lstatSync(pointerPath);
		if (st.isSymbolicLink() || !st.isFile() || st.size > 128) return undefined;
		const id = readFileSync(pointerPath, "utf8").trim();
		return isValidSessionId(id) ? id : undefined;
	} catch {
		return undefined;
	}
}

function writeRouterPointer(cwd: string, home: string, id: string): void {
	const pointerPath = join(projectDir(cwd, home), ROUTER_POINTER_FILE);
	const tmp = `${pointerPath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
	try {
		writeFileSync(tmp, `${id}\n`, { encoding: "utf8", mode: 0o600 });
		renameSync(tmp, pointerPath);
		chmodSync(pointerPath, 0o600);
	} catch {
		try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
	}
}

function isRouterSession(id: string, cwd: string, home: string): boolean {
	return readSession(id, cwd, home, 64).some(
		(message) => message.type === "system" && message.content.startsWith("ROUTER_STATE:"),
	);
}

export interface RouterConfig {
	model: string;                    // dedicated routing model; SuperAgent resolves from user selection by default
	globalMemoryMaxTokens: number;    // token budget for global memory
	heartbeatIntervalMs: number;      // how often to refresh liveness
	passThroughThresholdMs: number;
}

export const DEFAULT_ROUTER_CONFIG: RouterConfig = {
	model: "deepseek-v4.1-flash",     // standalone Router default; SuperAgent inherits selected model unless configured
	globalMemoryMaxTokens: 8000,
	heartbeatIntervalMs: 30000,
	passThroughThresholdMs: 300000,
};

export interface RouterState {
	sessionId: string;
	cwd: string;
	createdAt: number;
	lastHeartbeat: number;
	globalMemory: string;             // condensed cross-task memory
	activeSubscriptions: Map<string, WorkerSubscription>; // taskId -> subscription
	routingStats: RoutingStats;
}

export interface WorkerSubscription {
	taskId: string;
	workerSessionId: string;
	workerType: string;
	triggerType: string;              // what event triggered this worker
	subscribedAt: number;
	lastEventAt: number;
	eventCount: number;
}

export interface RoutingStats {
	totalRoutes: number;
	passThroughRoutes: number;
	routerTokenUsage: number;
	workerTokenUsage: number;
}

export interface RouterClassifierInput {
	event: RouterEvent;
	context: string;
	model: string;
}

export type RouterClassifier = (input: RouterClassifierInput) => Promise<RouteDecision | null>;

export interface RouteDecision {
	action: "route" | "pass_through" | "reject" | "escalate";
	workerType?: string;
	reason: string;
	contextSummary: string;
	estimatedTokens: number;
	speculativeHit?: boolean;
	speculativeResult?: unknown;
}

export class Router {
	private state: RouterState;
	private config: RouterConfig;
	private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
	private session: SessionHandle;
	private lastPersistedState = "";
	private classifier?: RouterClassifier;

	constructor(
		cwd: string,
		config: Partial<RouterConfig> = {},
		home: string = runtimeHome(),
		classifier?: RouterClassifier,
	) {
		this.config = { ...DEFAULT_ROUTER_CONFIG, ...config };
		this.classifier = classifier;
		const pointedId = readRouterPointer(cwd, home);
		const pointedEntry = pointedId ? getSessionEntry(pointedId, cwd, home) : undefined;
		const prior = pointedEntry && isRouterSession(pointedEntry.id, cwd, home)
			? pointedEntry
			: listSessions(cwd, home, { limit: 1000, includeFirstUserLine: false }).find((entry) =>
				isRouterSession(entry.id, cwd, home),
			);
		this.session = prior ? { id: prior.id, path: prior.path } : createSession(cwd, home);
		writeRouterPointer(cwd, home, this.session.id);
		this.state = this.loadOrInitState(cwd, home);
		// Materialize the durable Router session immediately so dependent stores
		// (e.g. SubscriptionManager) can attach before the first routed event.
		this.persistState();
		this.startHeartbeat();
	}

	private loadOrInitState(cwd: string, home: string): RouterState {
		const messages = readSession(this.session.id, cwd, home);
		if (messages.length > 0) {
			// Try to restore from last system message with router state
			for (let i = messages.length - 1; i >= 0; i--) {
				const msg = messages[i];
				if (msg.type === "system" && msg.content.startsWith("ROUTER_STATE:")) {
					try {
						const parsed = JSON.parse(msg.content.slice("ROUTER_STATE:".length));
						return {
							sessionId: this.session.id,
							cwd,
							createdAt: parsed.createdAt ?? Date.now(),
							lastHeartbeat: Date.now(),
							globalMemory: parsed.globalMemory ?? "",
							activeSubscriptions: new Map(Object.entries(parsed.activeSubscriptions ?? {})),
							routingStats: parsed.routingStats ?? { totalRoutes: 0, passThroughRoutes: 0, routerTokenUsage: 0, workerTokenUsage: 0 },
						};
					} catch {
						// fall through to fresh state
					}
				}
			}
		}

		return {
			sessionId: this.session.id,
			cwd,
			createdAt: Date.now(),
			lastHeartbeat: Date.now(),
			globalMemory: "",
			activeSubscriptions: new Map(),
			routingStats: { totalRoutes: 0, passThroughRoutes: 0, routerTokenUsage: 0, workerTokenUsage: 0 },
		};
	}

	private startHeartbeat(): void {
		this.heartbeatTimer = setInterval(() => {
			this.state.lastHeartbeat = Date.now();
		}, this.config.heartbeatIntervalMs);
		this.heartbeatTimer.unref?.();
	}

	stop(): void {
		if (this.heartbeatTimer) {
			clearInterval(this.heartbeatTimer);
			this.heartbeatTimer = null;
		}
		this.persistState();
	}

	private persistState(): void {
		const snapshot = redactSecrets(JSON.stringify({
			createdAt: this.state.createdAt,
				globalMemory: this.state.globalMemory,
				activeSubscriptions: Object.fromEntries(this.state.activeSubscriptions),
				routingStats: this.state.routingStats,
			})).text;
		if (snapshot === this.lastPersistedState) return;
		const stateMsg: ConversationMessage = { type: "system", content: `ROUTER_STATE:${snapshot}` };
		appendMessage(this.session, stateMsg);
		this.lastPersistedState = snapshot;
		this.state.lastHeartbeat = Date.now();
	}

	// Main routing decision point - called for each incoming event/trigger
	async route(event: RouterEvent, options: { allowPassThrough?: boolean } = {}): Promise<RouteDecision> {
		this.state.routingStats.totalRoutes++;

		const subscription = this.state.activeSubscriptions.get(event.taskId);
		if (options.allowPassThrough !== false && subscription && this.shouldPassThrough(event, subscription)) {
			subscription.lastEventAt = Date.now();
			subscription.eventCount++;
			this.state.routingStats.passThroughRoutes++;
			this.state.routingStats.routerTokenUsage += this.estimateTokens(event.content);
			const decision: RouteDecision = {
				action: "pass_through",
				reason: `Existing subscription for task ${event.taskId}`,
				contextSummary: this.buildContextSummary(subscription),
				estimatedTokens: 0,
			};
			this.persistState();
			return decision;
		}

		const fastDecision = this.fastPathRoute(event);
		if (fastDecision) {
			this.state.routingStats.routerTokenUsage += this.estimateTokens(event.content);
			if (fastDecision.action === "route" && fastDecision.workerType) {
				this.createSubscription(event.taskId, fastDecision.workerType, event.triggerType);
			}
			this.persistState();
			return fastDecision;
		}

		const decision = await this.slowPathRoute(event);
		if (decision.action === "route" && decision.workerType) {
			this.createSubscription(event.taskId, decision.workerType, event.triggerType);
		}
		this.persistState();
		return decision;
	}

	private fastPathRoute(event: RouterEvent): RouteDecision | null {
		// Pattern-based fast routing for common cases
		const content = event.content.toLowerCase();

		// GitHub events → code worker
		if (event.triggerType === "github" || content.includes("pull request") || content.includes("pr #")) {
			return {
				action: "route",
				workerType: "code",
				reason: "GitHub event detected (fast path)",
				contextSummary: "GitHub PR/issue event",
				estimatedTokens: 100,
			};
		}

		// IM/chat remains conversational unless the message explicitly asks for code work.
		if (event.triggerType === "im" || event.triggerType === "chat") {
			if (this.isExplicitCodeTask(event.content)) {
				return {
					action: "route", workerType: "code",
					reason: "Explicit code task in IM/chat",
					contextSummary: "User code request", estimatedTokens: 100,
				};
			}
			return {
				action: "route",
				workerType: "conversation",
				reason: "IM/chat message (fast path)",
				contextSummary: "User chat message",
				estimatedTokens: 50,
			};
		}

		// Scheduled/cron → maintenance worker
		if (event.triggerType === "cron" || event.triggerType === "scheduled") {
			return {
				action: "route",
				workerType: "maintenance",
				reason: "Scheduled task (fast path)",
				contextSummary: "Periodic maintenance",
				estimatedTokens: 50,
			};
		}

		return null;
	}

	private async slowPathRoute(event: RouterEvent): Promise<RouteDecision> {
		const context = this.buildRoutingContext(event);
		if (this.classifier) {
			try {
				const decision = await this.classifier({ event, context, model: this.config.model });
				if (decision) {
					this.state.routingStats.routerTokenUsage += Math.max(0, decision.estimatedTokens);
					return { ...decision, contextSummary: decision.contextSummary || context.slice(0, 500) };
				}
			} catch {
				// A router-model outage must not block the task; use deterministic fallback.
			}
		}
		const classification = this.classifyWithHeuristics(event.content);
		this.state.routingStats.routerTokenUsage += classification.estimatedTokens;
		return {
			action: classification.action,
			workerType: classification.workerType,
			reason: classification.reason,
			contextSummary: context.slice(0, 500),
			estimatedTokens: classification.estimatedTokens,
		};
	}

	private buildRoutingContext(event: RouterEvent): string {
		const mem = this.state.globalMemory ? `\nGLOBAL MEMORY:\n${this.state.globalMemory}\n` : "";
		const subs = this.state.activeSubscriptions.size > 0
			? `\nACTIVE SUBSCRIPTIONS: ${Array.from(this.state.activeSubscriptions.keys()).join(", ")}\n`
			: "";
		return `EVENT: ${event.triggerType}\nTASK: ${event.taskId}\nCONTENT: ${event.content}${mem}${subs}`;
	}

	/** Turkish-aware Unicode normalization, followed by an ASCII-friendly accent fold. */
	private normalizeIntent(content: string): string {
		return content.replace(/İ|I\u0307/g, "i").replace(/I/g, "ı")
			.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/ı/g, "i");
	}

	/** Match only complete words/phrases, never fragments of longer Unicode words. */
	private matchesIntent(content: string, patterns: string[]): boolean {
		return patterns.some((pattern) =>
			new RegExp("(?<![\\p{L}\\p{N}_])(?:" + pattern + ")(?![\\p{L}\\p{N}_])", "u").test(content)
		);
	}

	private isExplicitCodeTask(content: string): boolean {
		const normalized = this.normalizeIntent(content);
		return /\x60{3}|(?:^|[^\p{L}\p{N}_])[\w./-]+\.(?:ts|tsx|py|rs|go|sql)(?![\p{L}\p{N}_])/u.test(normalized) ||
			this.matchesIntent(normalized, [
				"implement", "write\\s+code", "function", "class", "bug", "fix", "refactor",
				"test", "compile", "typecheck", "stack\\s+trace", "pull\\s+request",
				"pr\\s*#\\s*\\d+", "duzelt", "hata", "kod", "refaktor", "uygula",
				"derle", "yama(?:n)?",
			]);
	}

	private classifyWithHeuristics(context: string): { action: RouteDecision["action"]; workerType?: string; reason: string; estimatedTokens: number } {
		const lower = this.normalizeIntent(context);

		if (this.isExplicitCodeTask(context)) {
			return { action: "route", workerType: "code", reason: "Code task keywords detected", estimatedTokens: 200 };
		}

		if (this.matchesIntent(lower, [
			"research", "analyze", "investigate", "search", "find", "compare",
			"benchmark", "audit", "paper", "arxiv", "arastir", "incele",
			"analiz", "karsilastir", "denetle", "ozetle",
		])) {
			return { action: "route", workerType: "research", reason: "Research/analysis task", estimatedTokens: 200 };
		}

		if (this.matchesIntent(lower, [
			"maintenance", "cleanup", "prune", "backup", "rotate", "healthcheck",
			"cron", "bakim", "temizle", "temizlik", "yedekle",
		])) {
			return { action: "route", workerType: "maintenance", reason: "Maintenance task keywords detected", estimatedTokens: 200 };
		}

		return { action: "route", workerType: "conversation", reason: "Default conversation worker", estimatedTokens: 100 };
	}

	private shouldPassThrough(event: RouterEvent, subscription: WorkerSubscription): boolean {
		// Pass-through if same task and recent activity
		const timeSinceLastEvent = Date.now() - subscription.lastEventAt;
		return subscription.triggerType === event.triggerType && timeSinceLastEvent >= 0 && timeSinceLastEvent < this.configPassThroughWindowMs();
	}

	private configPassThroughWindowMs(): number { return this.config.passThroughThresholdMs; }

	private createSubscription(taskId: string, workerType: string, triggerType: string): void {
		// In production, this would spawn a Worker session via Fleet/Zeus
		// For now, create a placeholder subscription
		const workerSessionId = ""; // Bound to the real session by SuperAgent after spawn.
		this.state.activeSubscriptions.set(taskId, {
			taskId,
			workerSessionId,
			workerType,
			triggerType,
			subscribedAt: Date.now(),
			lastEventAt: Date.now(),
			eventCount: 1,
		});
	}

	updateSubscription(taskId: string): void {
		const sub = this.state.activeSubscriptions.get(taskId);
		if (sub) {
			sub.lastEventAt = Date.now();
			sub.eventCount++;
		}
	}

	bindWorkerSession(taskId: string, workerSessionId: string): void {
		const subscription = this.state.activeSubscriptions.get(taskId);
		if (subscription) {
			subscription.workerSessionId = workerSessionId;
			this.persistState();
		}
	}

	failSubscription(taskId: string): void {
		this.state.activeSubscriptions.delete(taskId);
		this.persistState();
	}

	completeSubscription(taskId: string, workerTokensUsed: number): void {
		const sub = this.state.activeSubscriptions.get(taskId);
		if (sub) {
			this.state.routingStats.workerTokenUsage += workerTokensUsed;
			this.state.activeSubscriptions.delete(taskId);
			// Update global memory with task outcome
			this.updateGlobalMemory(taskId, workerTokensUsed);
			this.persistState();
		}
	}

	private updateGlobalMemory(taskId: string, tokensUsed: number): void {
		// Condense task outcome into global memory
		// In production, this would use the router model to summarize
		const entry = redactSecrets(`[${new Date().toISOString()}] Task ${taskId} completed (${tokensUsed} tokens)`).text;
		const lines = this.state.globalMemory.split("\n").filter(Boolean);
		lines.push(entry);
		// Keep within token budget (rough approximation: 1 token ≈ 4 chars)
		const maxChars = this.config.globalMemoryMaxTokens * 4;
		let total = 0;
		const kept: string[] = [];
		for (let i = lines.length - 1; i >= 0; i--) {
			total += lines[i].length;
			if (total > maxChars) break;
			kept.unshift(lines[i]);
		}
		this.state.globalMemory = redactSecrets(kept.join("\n")).text;
	}

	private buildContextSummary(subscription: WorkerSubscription): string {
		return `Worker ${subscription.workerSessionId} handling task ${subscription.taskId} (${subscription.eventCount} events)`;
	}

	private estimateTokens(text: string): number {
		return Math.ceil(text.length / 4);
	}

	getState(): RouterState {
		return {
			...this.state,
			activeSubscriptions: new Map([...this.state.activeSubscriptions].map(([key, value]) => [key, { ...value }])),
			routingStats: { ...this.state.routingStats },
		};
	}

	getSession(): SessionHandle {
		return this.session;
	}
}

export interface RouterEvent {
	taskId: string;
	eventId?: string;
	triggerType: string;     // "github" | "im" | "cron" | "webhook" | "manual" | ...
	content: string;
	metadata?: Record<string, unknown>;
}

// Factory for creating Router instances
export function createRouter(cwd: string, config?: Partial<RouterConfig>, home?: string, classifier?: RouterClassifier): Router {
	return new Router(cwd, config, home, classifier);
}