// Subscription/Pass-through routing using wire messaging
// Implements the event-driven trigger system from DeepSeek Harness paper:
// - Fast/Slow Path filtering
// - Subscription/Pass-through routing
// - Inline&Spill + Chain of Recall context management
// - Speculative execution

import type { RouterEvent, RouteDecision } from "./router.ts";
import { existsSync, statSync } from "node:fs";
import { createSession, appendMessage, readSession, getSessionEntry, resolveSessionPath } from "../session/store.ts";
import type { SessionHandle } from "../session/types.ts";
import { runtimeHome } from "../profile/runtime.ts";

export interface SubscriptionConfig {
	passThroughThresholdMs: number;    // time window for pass-through eligibility
	maxSubscriptions: number;          // max concurrent subscriptions per router
	spillThresholdTokens: number;      // when to spill context to storage
	recallDepth: number;               // how many prior events to recall
	speculativeTimeoutMs: number;      // max time for speculative execution
	maxPendingEventsPerSubscription?: number; // hard bound on unacknowledged delivery
	maxDeadLetters?: number;           // bounded diagnostic history
}

export const DEFAULT_SUBSCRIPTION_CONFIG: SubscriptionConfig = {
	passThroughThresholdMs: 300000,    // 5 minutes
	maxSubscriptions: 50,
	spillThresholdTokens: 4000,
	recallDepth: 10,
	speculativeTimeoutMs: 10000,
	maxPendingEventsPerSubscription: 100,
	maxDeadLetters: 32,
};

export interface SpeculativeResult {
	taskId: string;
	triggerType: string;
	content: string;
	summary?: string;
	findings?: string;
	metadata?: Record<string, unknown>;
	cachedAt: number;
	expiresAt: number;
	estimatedTokens?: number;
}

export type SpeculativeRunner = (
	event: RouterEvent,
	contextSummary: string,
) => Promise<Partial<SpeculativeResult> | void>;

export interface RecallQuery {
	triggerType?: string;
	query?: string;
	maxResults?: number;
	includeMetadata?: boolean;
}

export interface SubscriptionEvent {
	type: "event" | "ack" | "complete" | "error" | "spill" | "recall";
	taskId: string;
	eventId: string;
	triggerType: string;
	content: string;
	metadata?: Record<string, unknown>;
	timestamp: number;
	workerSessionId?: string;
	contextRef?: string;               // reference to spilled context
	chainIndex?: number;               // position in Chain of Recall
}

export interface Subscription {
	taskId: string;
	workerSessionId: string;
	triggerType: string;
	routerSessionId: string;
	createdAt: number;
	lastEventAt: number;
	eventCount: number;
	contextBuffer: SubscriptionEvent[]; // in-memory recent events
	spilledContextRefs: string[];       // references to spilled context
	status: "active" | "paused" | "completed" | "failed";
	deliveredEventIds?: string[]; // durable acknowledgement for restart-safe backpressure accounting
}

export interface DeliveryDeadLetter {
	taskId: string;
	eventId: string;
	reason: "capacity_exceeded";
	timestamp: number;
}

export interface SubscriptionDeliveryHealthSnapshot {
	observedAt: number;
	active: number;
	pendingEvents: number;
	droppedEvents: number;
	recentDeadLetters: DeliveryDeadLetter[];
	subscriptions: Array<{
		taskId: string;
		workerSessionId: string;
		status: Subscription["status"];
		pendingEvents: number;
		lastEventAt: number;
		lastEventAgeMs: number;
		spilledRefs: number;
	}>;
}

interface SpilledEventsCacheEntry {
	refsKey: string;
	stats: Array<{ path: string; size: number; mtimeMs: number }>;
	events: SubscriptionEvent[];
	eventIds: Set<string>;
}

const EMPTY_SPILLED_ENTRY: { events: SubscriptionEvent[]; eventIds: Set<string> } = {
	events: [],
	eventIds: new Set<string>(),
};

export class SubscriptionManager {
	private subscriptions: Map<string, Subscription> = new Map();
	private config: SubscriptionConfig;
	private routerSessionId: string;
	private cwd: string;
	private home: string;
	private spillSessions = new Map<string, SessionHandle>();
	private spilledEventsCache = new Map<string, SpilledEventsCacheEntry>();
	private deliveredSetCache = new WeakMap<Subscription, { len: number; ref: string[] | undefined; set: Set<string> }>();
	private routerSession?: SessionHandle;
	private lastPersistedState = "";
	private speculativeCache: Map<string, SpeculativeResult> = new Map();
	private deadLetters: DeliveryDeadLetter[] = [];
	private droppedEvents = 0;

	constructor(routerSessionId: string, config: Partial<SubscriptionConfig> = {}, cwd = process.cwd(), home = runtimeHome()) {
		this.routerSessionId = routerSessionId;
		this.config = { ...DEFAULT_SUBSCRIPTION_CONFIG, ...config };
		this.cwd = cwd;
		this.home = home;
		try {
			const entry = getSessionEntry(routerSessionId, cwd, home);
			if (entry) this.routerSession = { id: routerSessionId, path: entry.path };
			else {
				const path = resolveSessionPath(cwd, routerSessionId, home);
				if (existsSync(path)) this.routerSession = { id: routerSessionId, path };
			}
		} catch {
			// Unit-test or standalone manager without a durable Router session.
		}
		this.restoreState();
	}

	private restoreState(): void {
		if (!this.routerSession) return;
		const messages = readSession(this.routerSessionId, this.cwd, this.home);
		for (let index = messages.length - 1; index >= 0; index--) {
			const message = messages[index];
			if (message.type !== "system" || !message.content.startsWith("SUBSCRIPTION_STATE:")) continue;
			try {
				const parsed = JSON.parse(message.content.slice("SUBSCRIPTION_STATE:".length));
				if (!Array.isArray(parsed)) continue;
				for (const raw of parsed) {
					if (!raw || typeof raw.taskId !== "string" || typeof raw.workerSessionId !== "string" || typeof raw.triggerType !== "string") continue;
					const subscription = raw as Subscription;
					this.subscriptions.set(subscription.taskId, subscription);
					for (const sessionId of subscription.spilledContextRefs ?? []) {
						try {
							const entry = getSessionEntry(sessionId, this.cwd, this.home);
						if (entry) this.spillSessions.set(subscription.taskId, { id: sessionId, path: entry.path });
						else this.spillSessions.set(subscription.taskId, { id: sessionId, path: resolveSessionPath(this.cwd, sessionId, this.home) });
						} catch {}
					}
				}
				this.lastPersistedState = JSON.stringify([...this.subscriptions.values()]);
				return;
			} catch {
				// Continue to the previous valid snapshot if the latest record is torn.
			}
		}
	}

	private persistState(): void {
		if (!this.routerSession) return;
		const snapshot = JSON.stringify([...this.subscriptions.values()]);
		if (snapshot === this.lastPersistedState) return;
		appendMessage(this.routerSession, { type: "system", content: `SUBSCRIPTION_STATE:${snapshot}` });
		this.lastPersistedState = snapshot;
	}

	// Create a new subscription when Router decides to route to a worker
	subscribe(
		taskId: string,
		workerSessionId: string,
		triggerType: string,
	): Subscription {
		const existing = this.subscriptions.get(taskId);
		if (existing) {
			if (existing.workerSessionId !== workerSessionId) this.bindWorkerSession(taskId, workerSessionId);
			return existing;
		}
		if (this.subscriptions.size >= this.config.maxSubscriptions) this.evictOldest();
		if (this.subscriptions.size >= this.config.maxSubscriptions && !this.subscriptions.has(taskId)) {
			throw new Error(`Maximum active subscriptions reached (${this.config.maxSubscriptions})`);
		}

		const sub: Subscription = {
			taskId,
			workerSessionId,
			triggerType,
			routerSessionId: this.routerSessionId,
			createdAt: Date.now(),
			lastEventAt: Date.now(),
			eventCount: 1,
			contextBuffer: [],
			spilledContextRefs: [],
			status: "active",
		};

		this.subscriptions.set(taskId, sub);
		this.persistState();
		return sub;
	}

	// Process incoming event through subscription system
	async processEvent(event: RouterEvent): Promise<RouteDecision> {
		const subscription = this.subscriptions.get(event.taskId);

		// Routing and worker creation belong to Router/SuperAgent. This manager
		// never invents a worker session id for a task that has not been spawned.
		if (!subscription) {
			return { action: "route", reason: "No active worker subscription", contextSummary: "", estimatedTokens: 0 };
		}

		// Increment event count for all events
		subscription.eventCount++;

		// Check pass-through eligibility
		if (this.shouldPassThrough(event, subscription)) {
			const decision = this.passThrough(event, subscription);
			this.persistState();
			return decision;
		}

		// Event doesn't qualify for pass-through, needs re-routing
		this.persistState();
		return { action: "route", reason: "Pass-through expired", contextSummary: "", estimatedTokens: 200 };
	}

	private shouldPassThrough(event: RouterEvent, subscription: Subscription): boolean {
		// Pass-through if same trigger type and within time window
		if (subscription.triggerType !== event.triggerType) return false;
		if (subscription.status !== "active") return false;
		const elapsed = Date.now() - subscription.lastEventAt;
		return elapsed < this.config.passThroughThresholdMs;
	}

	private passThrough(event: RouterEvent, subscription: Subscription): RouteDecision {
		// Build context from Chain of Recall
		const context = this.buildRecallContext(subscription);
		const delivered = this.getDeliveredSet(subscription);
		const spilled = this.readSpilledEntry(subscription);
		if (event.eventId && (
			delivered.has(event.eventId) ||
			spilled.eventIds.has(event.eventId) ||
			subscription.contextBuffer.some((item) => item.type === "event" && item.eventId === event.eventId)
		)) {
			return { action: "pass_through", reason: "Duplicate event already recorded", contextSummary: context, estimatedTokens: 0 };
		}
		if (this.pendingEventCountFor(subscription, delivered, spilled.events) >= this.maxPendingEvents()) {
			this.recordDroppedEvent(event);
			return { action: "escalate", reason: "Subscription delivery backpressure: pending queue full", contextSummary: context, estimatedTokens: 0 };
		}
		subscription.lastEventAt = Date.now();

		// Check speculative cache for pre-computed hit
		const speculative = this.getSpeculativeResult(event.taskId, event.triggerType, event.content);

		// Add to context buffer. processEvent already increments eventCount.
		const subEvent: SubscriptionEvent = {
			type: "event",
			taskId: event.taskId,
			eventId: event.eventId ?? `evt-${crypto.randomUUID()}`,
			triggerType: event.triggerType,
			content: event.content,
			metadata: event.metadata,
			timestamp: Date.now(),
			workerSessionId: subscription.workerSessionId,
			chainIndex: subscription.contextBuffer.length,
		};

		subscription.contextBuffer.push(subEvent);

		// Check if we need to spill context
		const estimatedTokens = this.estimateContextTokens(subscription.contextBuffer);
		if (estimatedTokens > this.config.spillThresholdTokens) {
			this.spillContext(subscription);
		}

		return {
			action: "pass_through",
			reason: speculative ? `Speculative cache hit for ${subscription.workerSessionId}` : `Pass-through to ${subscription.workerSessionId}`,
			contextSummary: context,
			estimatedTokens: 0, // pass-through uses minimal router tokens
			speculativeHit: Boolean(speculative),
			speculativeResult: speculative,
		};
	}

	private getDeliveredSet(sub: Subscription): Set<string> {
		const ref = sub.deliveredEventIds;
		const len = ref?.length ?? 0;
		const cached = this.deliveredSetCache.get(sub);
		if (cached && cached.ref === ref && cached.len === len) {
			return cached.set;
		}
		const set = new Set<string>(ref ?? []);
		this.deliveredSetCache.set(sub, { len, ref, set });
		return set;
	}

	private resolveSpillPath(sessionId: string): string {
		const entry = getSessionEntry(sessionId, this.cwd, this.home);
		return entry ? entry.path : resolveSessionPath(this.cwd, sessionId, this.home);
	}

	private readSpilledEntry(subscription: Subscription): { events: SubscriptionEvent[]; eventIds: Set<string> } {
		if (subscription.spilledContextRefs.length === 0) {
			return EMPTY_SPILLED_ENTRY;
		}
		const refsKey = subscription.spilledContextRefs.join("\0");
		const cached = this.spilledEventsCache.get(subscription.taskId);
		if (cached && cached.refsKey === refsKey) {
			let valid = true;
			try {
				for (const s of cached.stats) {
					const st = statSync(s.path);
					if (st.size !== s.size || st.mtimeMs !== s.mtimeMs) {
						valid = false;
						break;
					}
				}
			} catch {
				valid = false;
			}
			if (valid) return cached;
			this.spilledEventsCache.delete(subscription.taskId);
		}

		const recalled: SubscriptionEvent[] = [];
		const stats: Array<{ path: string; size: number; mtimeMs: number }> = [];
		let readFailed = false;
		for (const sessionId of subscription.spilledContextRefs) {
			try {
				const path = this.resolveSpillPath(sessionId);
				const st = statSync(path);
				stats.push({ path, size: st.size, mtimeMs: st.mtimeMs });
				for (const message of readSession(sessionId, this.cwd, this.home)) {
					if (message.type !== "system" || !message.content.startsWith("SUBSCRIPTION_SPILL:")) continue;
					try {
						const events = JSON.parse(message.content.slice("SUBSCRIPTION_SPILL:".length));
						if (Array.isArray(events)) recalled.push(...events);
					} catch {}
				}
			} catch {
				readFailed = true;
			}
		}
		const eventIds = new Set<string>();
		for (const ev of recalled) {
			if (ev.eventId) eventIds.add(ev.eventId);
		}
		if (!readFailed) {
			this.spilledEventsCache.set(subscription.taskId, {
				refsKey,
				stats,
				events: recalled,
				eventIds,
			});
		} else {
			this.spilledEventsCache.delete(subscription.taskId);
		}
		return { events: recalled, eventIds };
	}

	private readSpilledEvents(subscription: Subscription): SubscriptionEvent[] {
		return this.readSpilledEntry(subscription).events;
	}

	private buildRecallContext(subscription: Subscription): string {
		const recent = [...this.readSpilledEvents(subscription), ...subscription.contextBuffer].slice(-this.config.recallDepth);
		return recent.map((event) => `[${new Date(event.timestamp).toISOString()}] ${event.triggerType}: ${event.content.slice(0, 200)}`).join("\n");
	}

	private spillContext(subscription: Subscription): void {
		const toSpill = subscription.contextBuffer.slice(0, -this.config.recallDepth);
		if (toSpill.length === 0) return;
		try {
			let session = this.spillSessions.get(subscription.taskId);
			if (!session && subscription.spilledContextRefs.length > 0) {
				const sessionId = subscription.spilledContextRefs[0];
				const entry = getSessionEntry(sessionId, this.cwd, this.home);
				session = entry ? { id: sessionId, path: entry.path } : { id: sessionId, path: resolveSessionPath(this.cwd, sessionId, this.home) };
				this.spillSessions.set(subscription.taskId, session);
			}
			if (!session) {
				session = createSession(this.cwd, this.home);
				this.spillSessions.set(subscription.taskId, session);
				subscription.spilledContextRefs.push(session.id);
			}
			appendMessage(session, {
				type: "system",
				content: `SUBSCRIPTION_SPILL:${JSON.stringify(toSpill)}`,
			});
			// Only discard events after a durable append has succeeded.
			subscription.contextBuffer = subscription.contextBuffer.slice(-this.config.recallDepth);

			const cached = this.spilledEventsCache.get(subscription.taskId);
			if (cached) {
				const refsKey = subscription.spilledContextRefs.join("\0");
				if (cached.refsKey === refsKey) {
					try {
						const st = statSync(session.path);
						const statEntry = cached.stats.find((s) => s.path === session.path);
						if (statEntry) {
							statEntry.size = st.size;
							statEntry.mtimeMs = st.mtimeMs;
							cached.events.push(...toSpill);
							for (const ev of toSpill) {
								if (ev.eventId) cached.eventIds.add(ev.eventId);
							}
						} else {
							this.spilledEventsCache.delete(subscription.taskId);
						}
					} catch {
						this.spilledEventsCache.delete(subscription.taskId);
					}
				} else {
					this.spilledEventsCache.delete(subscription.taskId);
				}
			}
		} catch {
			// Disk pressure must never silently destroy the in-memory context.
		}
	}

	private getSpeculativeKey(taskId: string, triggerType: string, content: string): string {
		return `${taskId}:${triggerType}:${content.trim().slice(0, 300)}`;
	}

	// Speculative execution: pre-fetch likely next events & cache results
	async speculativeExecute(
		taskId: string,
		predictedEvents: RouterEvent[],
		runner?: SpeculativeRunner,
	): Promise<SpeculativeResult[]> {
		const subscription = this.subscriptions.get(taskId);
		if (!subscription || subscription.status !== "active") return [];

		const results: SpeculativeResult[] = [];
		const startTime = Date.now();
		this.pruneExpiredSpeculative();
		// Pre-build context from Chain of Recall once per speculative batch.
		const context = this.buildRecallContext(subscription);

		for (const predicted of predictedEvents) {
			if (Date.now() - startTime > this.config.speculativeTimeoutMs) break;

			let runResult: Partial<SpeculativeResult> | undefined;
			if (runner) {
				try {
					const result = await runner(predicted, context);
					if (result) runResult = result;
				} catch {
					continue;
				}
			}

			const now = Date.now();
			const entry: SpeculativeResult = {
				taskId,
				triggerType: predicted.triggerType,
				content: predicted.content,
				summary: runResult?.summary ?? `Speculative warm-up: ${predicted.triggerType}`,
				findings: runResult?.findings,
				metadata: runResult?.metadata ?? predicted.metadata,
				cachedAt: now,
				expiresAt: now + this.config.speculativeTimeoutMs,
				estimatedTokens: runResult?.estimatedTokens ?? 0,
			};

			const key = this.getSpeculativeKey(taskId, predicted.triggerType, predicted.content);
			this.speculativeCache.set(key, entry);
			results.push(entry);
		}

		return results;
	}

	getSpeculativeResult(taskId: string, triggerType: string, content: string): SpeculativeResult | undefined {
		this.pruneExpiredSpeculative();
		const key = this.getSpeculativeKey(taskId, triggerType, content);
		return this.speculativeCache.get(key);
	}

	clearSpeculativeCache(taskId?: string): void {
		if (!taskId) {
			this.speculativeCache.clear();
			return;
		}
		for (const [key, value] of this.speculativeCache) {
			if (value.taskId === taskId) this.speculativeCache.delete(key);
		}
	}

	private pruneExpiredSpeculative(): void {
		const now = Date.now();
		for (const [key, entry] of this.speculativeCache) {
			if (now > entry.expiresAt) this.speculativeCache.delete(key);
		}
	}

	// Recall spilled context (Chain of Recall)
	async getQueuedEvents(taskId: string): Promise<SubscriptionEvent[]> {
		return this.recallContext(taskId, Number.MAX_SAFE_INTEGER);
	}

	async recallContext(taskId: string, depth: number): Promise<SubscriptionEvent[]> {
		const subscription = this.subscriptions.get(taskId);
		if (!subscription) return [];
		const recalled = [...this.readSpilledEvents(subscription), ...subscription.contextBuffer];
		return recalled.slice(-Math.max(0, Math.floor(depth)));
	}

	// Search spilled context and in-memory buffer (Chain of Recall index query)
	async searchRecallContext(taskId: string, filter: RecallQuery = {}): Promise<SubscriptionEvent[]> {
		const subscription = this.subscriptions.get(taskId);
		if (!subscription) return [];

		const allEvents = [...this.readSpilledEvents(subscription), ...subscription.contextBuffer];
		const maxResults = Math.max(1, filter.maxResults ?? 10);
		const queryLower = filter.query?.toLowerCase();

		const matches = allEvents.filter((event) => {
			if (filter.triggerType && event.triggerType !== filter.triggerType) return false;
			if (queryLower) {
				const contentMatch = event.content.toLowerCase().includes(queryLower);
				const metaMatch = filter.includeMetadata && event.metadata
					? JSON.stringify(event.metadata).toLowerCase().includes(queryLower)
					: false;
				if (!contentMatch && !metaMatch) return false;
			}
			return true;
		});

		return matches.slice(-maxResults);
	}

	// Complete subscription (worker finished)
	complete(taskId: string, workerTokens: number): void {
		const subscription = this.subscriptions.get(taskId);
		if (subscription) {
			subscription.status = "completed";
			this.unsubscribe(taskId);
		}
	}

	// Fail subscription
	fail(taskId: string, error: string): void {
		const subscription = this.subscriptions.get(taskId);
		if (subscription) {
			subscription.status = "failed";
			this.unsubscribe(taskId);
		}
	}

	/** Cleanup is idempotent. A stale worker cannot remove a rebound subscription. */
	unsubscribe(taskId: string, expectedWorkerSessionId?: string): boolean {
		const current = this.subscriptions.get(taskId);
		if (!current || (expectedWorkerSessionId !== undefined && current.workerSessionId !== expectedWorkerSessionId)) return false;
		this.subscriptions.delete(taskId);
		this.spillSessions.delete(taskId);
		this.spilledEventsCache.delete(taskId);
		this.clearSpeculativeCache(taskId);
		this.persistState();
		return true;
	}

	/** Acknowledge delivery only after a new Worker has durably accepted event IDs. */
	acknowledgeQueuedEvents(taskId: string, eventIds: readonly string[]): void {
		const sub = this.subscriptions.get(taskId);
		if (!sub || eventIds.length === 0) return;
		const accepted = new Set(sub.deliveredEventIds ?? []);
		for (const id of eventIds) if (id) accepted.add(id);
		sub.deliveredEventIds = [...accepted];
		this.persistState();
	}

	private maxPendingEvents(): number {
		const value = this.config.maxPendingEventsPerSubscription ?? 100;
		return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 100;
	}

	private recordDroppedEvent(event: RouterEvent): void {
		this.droppedEvents++;
		this.deadLetters.push({
			taskId: event.taskId, eventId: event.eventId ?? "",
			reason: "capacity_exceeded", timestamp: Date.now(),
		});
		const configured = this.config.maxDeadLetters ?? 32;
		const cap = Number.isFinite(configured) ? Math.max(0, Math.floor(configured)) : 32;
		if (this.deadLetters.length > cap) this.deadLetters.splice(0, this.deadLetters.length - cap);
	}

	private pendingEventsFor(sub: Subscription): SubscriptionEvent[] {
		const accepted = this.getDeliveredSet(sub);
		return [...this.readSpilledEvents(sub), ...sub.contextBuffer]
			.filter((event) => event.type === "event" && !accepted.has(event.eventId));
	}

	private pendingEventCountFor(
		sub: Subscription,
		accepted: Set<string> = this.getDeliveredSet(sub),
		spilledEvents: SubscriptionEvent[] = this.readSpilledEvents(sub),
	): number {
		let count = 0;
		for (const event of spilledEvents) {
			if (event.type === "event" && !accepted.has(event.eventId)) count++;
		}
		for (const event of sub.contextBuffer) {
			if (event.type === "event" && !accepted.has(event.eventId)) count++;
		}
		return count;
	}

	getDeliveryHealthSnapshot(observedAt: number = Date.now()): SubscriptionDeliveryHealthSnapshot {
		const now = Number.isFinite(observedAt) ? observedAt : Date.now();
		const subscriptions = [...this.subscriptions.values()]
			.map((sub) => ({
				taskId: sub.taskId, workerSessionId: sub.workerSessionId,
				status: sub.status, pendingEvents: this.pendingEventCountFor(sub),
				lastEventAt: sub.lastEventAt,
				lastEventAgeMs: Math.max(0, now - sub.lastEventAt),
				spilledRefs: sub.spilledContextRefs.length,
			})).sort((a, b) => a.taskId.localeCompare(b.taskId));
		return {
			observedAt: now,
			active: subscriptions.filter((sub) => sub.status === "active").length,
			pendingEvents: subscriptions.reduce((total, sub) => total + sub.pendingEvents, 0),
			droppedEvents: this.droppedEvents,
			recentDeadLetters: this.deadLetters.map((item) => ({ ...item })),
			subscriptions,
		};
	}

	getSubscription(taskId: string): Subscription | undefined {
		return this.subscriptions.get(taskId);
	}

	canSubscribe(taskId: string): boolean {
		if (this.subscriptions.has(taskId) || this.subscriptions.size < this.config.maxSubscriptions) return true;
		return [...this.subscriptions.values()].some((subscription) => subscription.status !== "active");
	}

	bindWorkerSession(taskId: string, workerSessionId: string): void {
		const subscription = this.subscriptions.get(taskId);
		if (subscription) {
			if (subscription.workerSessionId === workerSessionId) return;
			subscription.workerSessionId = workerSessionId;
			this.persistState();
		}
	}

	/** Record a follow-up for the orchestrator's durable queue without pretending
	 * that a one-shot Fleet worker is a live wire listener. */
	recordQueuedEvent(event: RouterEvent): SubscriptionEvent | undefined {
		const subscription = this.subscriptions.get(event.taskId);
		if (!subscription || subscription.status !== "active") return undefined;
		const delivered = this.getDeliveredSet(subscription);
		const spilled = this.readSpilledEntry(subscription);
		if (event.eventId) {
			const bufDup = subscription.contextBuffer.find(
				(entry) => entry.type === "event" && entry.eventId === event.eventId,
			);
			if (bufDup) return bufDup;
			if (spilled.eventIds.has(event.eventId)) {
				const spilledDup = spilled.events.find(
					(entry) => entry.type === "event" && entry.eventId === event.eventId,
				);
				if (spilledDup) return spilledDup;
			}
			if (delivered.has(event.eventId)) return undefined;
		}
		if (this.pendingEventCountFor(subscription, delivered, spilled.events) >= this.maxPendingEvents()) {
			this.recordDroppedEvent(event);
			return undefined;
		}
		const subEvent: SubscriptionEvent = {
			type: "event",
			taskId: event.taskId,
			eventId: event.eventId ?? `evt-${crypto.randomUUID()}`,
			triggerType: event.triggerType,
			content: event.content,
			metadata: event.metadata,
			timestamp: Date.now(),
			workerSessionId: subscription.workerSessionId,
			chainIndex: subscription.contextBuffer.length,
		};
		subscription.contextBuffer.push(subEvent);
		subscription.lastEventAt = subEvent.timestamp;
		subscription.eventCount++;
		if (this.estimateContextTokens(subscription.contextBuffer) > this.config.spillThresholdTokens) {
			this.spillContext(subscription);
		}
		this.persistState();
		return subEvent;
	}

	// Update liveness only; eventCount tracks inbound events, not model progress.
	updateSubscription(taskId: string): void {
		const sub = this.subscriptions.get(taskId);
		if (sub) sub.lastEventAt = Date.now();
	}

	getAllSubscriptions(): Subscription[] {
		return Array.from(this.subscriptions.values());
	}

	private evictOldest(): void {
		let oldest: Subscription | null = null;
		let oldestKey = "";
		for (const [key, sub] of this.subscriptions) {
			if (sub.status !== "active") {
				if (!oldest || sub.lastEventAt < oldest.lastEventAt) {
					oldest = sub;
					oldestKey = key;
				}
			}
		}
		if (oldestKey) {
			this.subscriptions.delete(oldestKey);
			this.spillSessions.delete(oldestKey);
			this.spilledEventsCache.delete(oldestKey);
		}
	}

	private estimateContextTokens(events: SubscriptionEvent[]): number {
		let total = 0;
		for (const e of events) {
			total += e.content.length;
			if (e.metadata) total += JSON.stringify(e.metadata).length;
		}
		return Math.ceil(total / 4);
	}

	// Get stats for monitoring
	getStats(): { active: number; totalEvents: number; spilledRefs: number } {
		let totalEvents = 0;
		let spilledRefs = 0;
		let active = 0;
		for (const sub of this.subscriptions.values()) {
			if (sub.status === "active") active++;
			totalEvents += sub.eventCount;
			spilledRefs += sub.spilledContextRefs.length;
		}
		return { active, totalEvents, spilledRefs };
	}
}
// Factory
export function createSubscriptionManager(
	routerSessionId: string,
	config?: Partial<SubscriptionConfig>,
	cwd?: string,
	home?: string,
): SubscriptionManager {
	return new SubscriptionManager(routerSessionId, config, cwd, home);
}